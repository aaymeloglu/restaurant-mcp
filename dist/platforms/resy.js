/**
 * Resy platform client implementing PlatformClient interface
 */
import axios, { AxiosError } from 'axios';
import { getCredential, getStoredCredential, setCredential } from '../credentials.js';
import { setupHint } from '../setup-hint.js';
import { BasePlatformClient } from './base.js';
import { cache, CacheKeys, CacheTTL } from '../services/cache.js';
import { rateLimiter } from '../services/rate-limiter.js';
import { fuzzyMatch } from '../utils/fuzzy.js';
import { normalizeName } from '../utils/normalize.js';
const BASE_URL = 'https://api.resy.com';
// ~22 miles: covers a metro area without pulling in other cities
const SEARCH_RADIUS_METERS = 35000;
const MIN_NAME_SCORE = 0.3;
function matchesName(query, venueName) {
    if (!query?.trim())
        return true;
    return fuzzyMatch(normalizeName(query), normalizeName(venueName)).score >= MIN_NAME_SCORE;
}
export class ResyPlatformClient extends BasePlatformClient {
    name = 'resy';
    client;
    apiKey = null;
    authToken = null;
    // One login shared by every request that finds the token expired at once
    refreshing = null;
    constructor() {
        super();
        this.client = axios.create({
            baseURL: BASE_URL,
            timeout: 15000, // 15 second timeout
        });
    }
    async ensureCredentials() {
        if (!this.apiKey) {
            this.apiKey = await getCredential('resy-api-key');
        }
        if (!this.authToken) {
            // Prefer the stored token: it is only written by a successful login/refresh,
            // whereas an env var (e.g. from the MCP client config) can go stale and would
            // otherwise force a password login on every server start.
            // An unreadable store must not stop a server that is configured entirely
            // through environment variables.
            const stored = await getStoredCredential('resy-auth-token').catch((error) => {
                console.error(`Resy: ignoring the local credential store: ${error instanceof Error ? error.message : error}`);
                return null;
            });
            this.authToken = stored ?? await getCredential('resy-auth-token');
        }
        if (!this.apiKey) {
            throw new Error(`Resy is not set up. ${setupHint('resy')}`);
        }
    }
    getHeaders() {
        const headers = {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Accept': 'application/json, text/plain, */*',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36',
            'Origin': 'https://resy.com',
            'Referer': 'https://resy.com/',
            'x-origin': 'https://resy.com',
        };
        if (this.apiKey) {
            headers['Authorization'] = `ResyAPI api_key="${this.apiKey}"`;
        }
        if (this.authToken) {
            headers['x-resy-auth-token'] = this.authToken;
            headers['x-resy-universal-auth'] = this.authToken;
        }
        return headers;
    }
    refreshToken() {
        if (!this.refreshing) {
            this.refreshing = this.loginWithStoredPassword().finally(() => { this.refreshing = null; });
        }
        return this.refreshing;
    }
    async loginWithStoredPassword() {
        const email = await getCredential('resy-email');
        const password = await getCredential('resy-password');
        if (!email || !password) {
            return false;
        }
        try {
            const response = await this.client.post('/3/auth/password', new URLSearchParams({ email, password }).toString(), { headers: this.getHeaders() });
            this.authToken = response.data.token;
            // The new token works for this process even if it cannot be saved.
            await setCredential('resy-auth-token', this.authToken).catch((error) => {
                console.error(`Resy: could not save the refreshed token: ${error instanceof Error ? error.message : error}`);
            });
            return true;
        }
        catch (error) {
            const status = error?.response?.status;
            console.error(`Resy token refresh failed${status ? ` (HTTP ${status})` : ''}:`, error instanceof Error ? error.message : error);
            return false;
        }
    }
    async request(method, url, data, retry = true) {
        await this.ensureCredentials();
        // Check rate limit
        if (!await rateLimiter.acquire(this.name)) {
            throw new Error('Rate limited. Please try again later.');
        }
        try {
            const config = { headers: this.getHeaders() };
            let response;
            if (method === 'get') {
                response = await this.client.get(url, { ...config, params: data });
            }
            else if (method === 'post') {
                const body = data ? new URLSearchParams(data).toString() : '';
                response = await this.client.post(url, body, config);
            }
            else {
                response = await this.client.delete(url, { ...config, params: data });
            }
            return response.data;
        }
        catch (error) {
            // Handle both 401 and 419 as auth errors
            if (error instanceof AxiosError && (error.response?.status === 401 || error.response?.status === 419) && retry) {
                console.error(`Resy auth error (${error.response?.status}), attempting token refresh...`);
                const refreshed = await this.refreshToken();
                if (refreshed) {
                    return this.request(method, url, data, false);
                }
                // Drop the cached values so a fresh setup run is picked up without a restart.
                this.apiKey = null;
                this.authToken = null;
                throw new Error(`Resy authentication failed. ${setupHint('resy')}`);
            }
            throw error;
        }
    }
    async search(query) {
        const date = query.date || this.today();
        const partySize = query.partySize || 2;
        const coords = this.getCityCoordinates(query.location);
        console.error(`Resy search: "${query.query}" in "${query.location}"`);
        try {
            await this.ensureCredentials();
            // /4/find ignores `query` and returns every bookable venue near the coordinates,
            // so name search goes through venuesearch (what resy.com's search box uses).
            // The radius keeps results in the requested city; without it the index is global.
            const response = await this.client.post('/3/venuesearch/search', {
                geo: { latitude: coords.lat, longitude: coords.lng, radius: SEARCH_RADIUS_METERS },
                query: query.query,
                types: ['venue'],
                per_page: 20,
                slot_filter: { day: date, party_size: partySize },
            }, { headers: { ...this.getHeaders(), 'Content-Type': 'application/json' }, timeout: 30000 });
            const hits = response.data?.search?.hits || [];
            // venuesearch is typo-tolerant and also matches non-name fields, so it can return
            // venues whose names have nothing to do with the query. Keep only name matches.
            const matches = hits.filter((hit) => matchesName(query.query, hit.name));
            console.error(`Resy search found ${matches.length} matching of ${hits.length} results`);
            return matches.map((hit) => this.mapSearchHit(hit));
        }
        catch (error) {
            console.error('Resy search error:', error instanceof Error ? error.message : error);
            return [];
        }
    }
    getLocationSlug(location) {
        const locationLower = location.toLowerCase();
        const locationSlugs = {
            'new york': 'new-york-ny',
            'nyc': 'new-york-ny',
            'manhattan': 'new-york-ny',
            'brooklyn': 'new-york-ny',
            'los angeles': 'los-angeles-ca',
            'la': 'los-angeles-ca',
            'chicago': 'chicago-il',
            'san francisco': 'san-francisco-ca',
            'sf': 'san-francisco-ca',
            'miami': 'miami-fl',
            'austin': 'austin-tx',
            'seattle': 'seattle-wa',
            'boston': 'boston-ma',
            'denver': 'denver-co',
            'atlanta': 'atlanta-ga',
            'dallas': 'dallas-tx',
            'houston': 'houston-tx',
            'philadelphia': 'philadelphia-pa',
            'washington': 'washington-dc',
            'dc': 'washington-dc',
            'las vegas': 'las-vegas-nv',
            'vegas': 'las-vegas-nv',
            'nashville': 'nashville-tn',
            'portland': 'portland-or',
            'san diego': 'san-diego-ca',
        };
        for (const [city, slug] of Object.entries(locationSlugs)) {
            if (locationLower.includes(city)) {
                return slug;
            }
        }
        // Default: convert location to slug format
        return locationLower.replace(/[^a-z0-9\s-]/g, '').replace(/\s+/g, '-');
    }
    getCityCoordinates(location) {
        const locationLower = location.toLowerCase();
        // Common city coordinates
        const cities = {
            'new york': { lat: 40.7128, lng: -73.9352 },
            'nyc': { lat: 40.7128, lng: -73.9352 },
            'manhattan': { lat: 40.7831, lng: -73.9712 },
            'brooklyn': { lat: 40.6782, lng: -73.9442 },
            'los angeles': { lat: 34.0522, lng: -118.2437 },
            'la': { lat: 34.0522, lng: -118.2437 },
            'chicago': { lat: 41.8781, lng: -87.6298 },
            'san francisco': { lat: 37.7749, lng: -122.4194 },
            'sf': { lat: 37.7749, lng: -122.4194 },
            'miami': { lat: 25.7617, lng: -80.1918 },
            'austin': { lat: 30.2672, lng: -97.7431 },
            'seattle': { lat: 47.6062, lng: -122.3321 },
            'boston': { lat: 42.3601, lng: -71.0589 },
            'denver': { lat: 39.7392, lng: -104.9903 },
            'atlanta': { lat: 33.7490, lng: -84.3880 },
            'dallas': { lat: 32.7767, lng: -96.7970 },
            'houston': { lat: 29.7604, lng: -95.3698 },
            'philadelphia': { lat: 39.9526, lng: -75.1652 },
            'washington': { lat: 38.9072, lng: -77.0369 },
            'dc': { lat: 38.9072, lng: -77.0369 },
            'las vegas': { lat: 36.1699, lng: -115.1398 },
            'vegas': { lat: 36.1699, lng: -115.1398 },
            'nashville': { lat: 36.1627, lng: -86.7816 },
            'portland': { lat: 45.5152, lng: -122.6784 },
            'san diego': { lat: 32.7157, lng: -117.1611 },
        };
        // Check if location matches any known city
        for (const [city, coords] of Object.entries(cities)) {
            if (locationLower.includes(city)) {
                return coords;
            }
        }
        // Default to New York if no match
        return { lat: 40.7128, lng: -73.9352 };
    }
    async getDetails(id) {
        const numericId = typeof id === 'string' ? parseInt(this.extractId(id), 10) : id;
        // Check cache
        const cacheKey = CacheKeys.details(this.name, numericId);
        const cached = cache.get(cacheKey);
        if (cached)
            return cached;
        try {
            // Use /4/find with venue_id to get venue info (same endpoint as availability)
            const data = await this.request('get', '/4/find', {
                lat: 0,
                long: 0,
                day: this.today(),
                party_size: 2,
                venue_id: numericId,
            });
            const venue = data.results?.venues?.[0];
            if (!venue)
                return null;
            // Build details from the find response
            const details = {
                id: this.createId(numericId),
                platformIds: { resy: numericId },
                name: venue.venue.name,
                cuisines: [],
                priceRange: 2,
                rating: 0,
                reviewCount: 0,
                address: {
                    street: '',
                    city: '',
                    state: '',
                    zip: '',
                },
                acceptsOnlineReservations: true,
                reservationPlatforms: [this.name],
                bookingUrls: {
                    resy: `https://resy.com/cities/ny/venues/${numericId}`,
                },
                images: [],
                lastUpdated: new Date().toISOString(),
            };
            cache.set(cacheKey, details, CacheTTL.RESTAURANT_DETAILS);
            return details;
        }
        catch (error) {
            console.error('Resy getDetails error:', error);
            return null;
        }
    }
    async getAvailability(id, date, partySize) {
        const numericId = typeof id === 'string' ? parseInt(this.extractId(id), 10) : id;
        // Check cache
        const cacheKey = CacheKeys.availability(this.name, numericId, date, partySize);
        const cached = cache.get(cacheKey);
        if (cached)
            return cached;
        try {
            const data = await this.request('get', '/4/find', {
                lat: 0,
                long: 0,
                day: date,
                party_size: partySize,
                venue_id: numericId,
            });
            const venue = data.results?.venues?.[0];
            if (!venue?.slots) {
                return [];
            }
            const slots = venue.slots.map((slot) => this.mapToTimeSlot(slot));
            cache.set(cacheKey, slots, CacheTTL.AVAILABILITY);
            return slots;
        }
        catch (error) {
            console.error('Resy getAvailability error:', error);
            return [];
        }
    }
    async makeReservation(params) {
        try {
            // /3/details requires the config token string (rgs://...), not the numeric config ID
            const configId = params.token || params.slotId;
            const details = await this.request('get', '/3/details', {
                config_id: configId,
                day: params.date,
                party_size: params.partySize,
            });
            // Get default payment method if available
            const defaultPayment = details.user.payment_methods?.find((p) => p.is_default);
            // Make the reservation
            const bookData = {
                book_token: details.book_token.value,
            };
            if (defaultPayment) {
                bookData.struct_payment_method = JSON.stringify({ id: defaultPayment.id });
            }
            const result = await this.request('post', '/3/book', bookData);
            // Invalidate availability cache
            cache.invalidate(`availability:${this.name}:*`);
            return {
                success: true,
                platform: this.name,
                reservationId: result.resy_token,
                confirmationDetails: `Reservation confirmed! Confirmation #: ${result.reservation_id}`,
            };
        }
        catch (error) {
            return {
                success: false,
                platform: this.name,
                error: error instanceof Error ? error.message : 'Failed to make reservation',
            };
        }
    }
    async isAvailable() {
        // Check cache
        const cacheKey = CacheKeys.health(this.name);
        const cached = cache.get(cacheKey);
        if (cached !== null)
            return cached;
        try {
            await this.ensureCredentials();
            // Health check: use a targeted query to avoid downloading the full venue catalog
            const check = () => this.client.get('/4/find', {
                headers: this.getHeaders(),
                params: { lat: 30.2672, long: -97.7431, day: this.today(), party_size: 2, query: 'health_check' },
                timeout: 10000,
            });
            let response;
            try {
                response = await check();
            }
            catch (error) {
                // An expired token is not an outage: refresh it as a real request would
                const status = error instanceof AxiosError ? error.response?.status : undefined;
                if ((status === 401 || status === 419) && await this.refreshToken())
                    response = await check();
                else
                    throw error;
            }
            const available = response.status === 200;
            cache.set(cacheKey, available, CacheTTL.PLATFORM_HEALTH);
            return available;
        }
        catch (error) {
            console.error('Resy isAvailable error:', error instanceof Error ? error.message : error);
            cache.set(cacheKey, false, CacheTTL.PLATFORM_HEALTH);
            return false;
        }
    }
    async isAuthenticated() {
        try {
            await this.ensureCredentials();
            if (!this.authToken)
                return false;
            // Try to get user reservations to verify auth
            await this.request('get', '/3/user/reservations');
            return true;
        }
        catch {
            return false;
        }
    }
    /**
     * Get book token and payment methods for a slot.
     * @param configToken The rgs:// config token string from a slot
     * @param date Date in YYYY-MM-DD format
     * @param partySize Number of guests
     */
    async getBookToken(configToken, date, partySize) {
        const details = await this.request('get', '/3/details', {
            config_id: configToken,
            day: date,
            party_size: partySize,
        });
        return {
            bookToken: details.book_token.value,
            expires: details.book_token.date_expires,
            paymentMethods: (details.user.payment_methods || []).map((p) => ({
                id: p.id,
                isDefault: p.is_default,
            })),
        };
    }
    /**
     * Book a slot using a book token from getBookToken().
     * @param bookToken The book_token value from /3/details
     * @param paymentMethodId Optional payment method ID; falls back to the account default
     */
    async bookWithToken(bookToken, paymentMethodId) {
        const bookData = { book_token: bookToken };
        if (paymentMethodId !== undefined) {
            bookData.struct_payment_method = JSON.stringify({ id: paymentMethodId });
        }
        const result = await this.request('post', '/3/book', bookData);
        cache.invalidate(`availability:${this.name}:*`);
        return result;
    }
    // Login method for credential management
    async login(email, password) {
        await this.ensureCredentials();
        const response = await this.client.post('/3/auth/password', new URLSearchParams({ email, password }).toString(), { headers: this.getHeaders() });
        this.authToken = response.data.token;
        await setCredential('resy-auth-token', this.authToken);
        await setCredential('resy-email', email);
        await setCredential('resy-password', password);
        return response.data;
    }
    // Get user's reservations
    async getReservations() {
        const data = await this.request('get', '/3/user/reservations');
        const venues = data.venues || {};
        return (data.reservations || []).map((res) => {
            const venue = res.venue?.id !== undefined ? venues[String(res.venue.id)] : undefined;
            const loc = venue?.location;
            const location = [loc?.neighborhood, loc?.locality, loc?.region].filter(Boolean).join(', ');
            const status = res.status?.no_show ? 'no_show' : res.status?.finished ? 'finished' : 'upcoming';
            return {
                reservationId: res.resy_token,
                reservationNumber: res.reservation_id,
                venue: { name: venue?.name || '', location },
                date: res.day,
                time: (res.time_slot || '').slice(0, 5),
                partySize: res.num_seats,
                status,
                cancellable: res.cancellation?.allowed === true,
            };
        });
    }
    // Cancel a reservation. Resy cancels via POST /3/cancel with the reservation's
    // resy_token (DELETE /3/book returns 405). Accepts either the resy_token or the
    // numeric confirmation number returned by make_reservation, resolving the latter
    // through the user's reservation list.
    async cancelReservation(idOrToken) {
        let resyToken = idOrToken;
        if (/^\d+$/.test(idOrToken)) {
            const match = (await this.getReservations()).find((r) => String(r.reservationNumber) === idOrToken);
            if (!match) {
                throw new Error(`No Resy reservation found with confirmation number ${idOrToken}.`);
            }
            resyToken = match.reservationId;
        }
        await this.request('post', '/3/cancel', { resy_token: resyToken });
    }
    // Helper methods
    mapSearchHit(hit) {
        return {
            id: this.createId(hit.id.resy),
            platform: this.name,
            platformId: hit.id.resy,
            name: hit.name,
            location: [hit.locality, hit.region].filter(Boolean).join(', ') || hit.location?.name || '',
            neighborhood: hit.neighborhood,
            cuisine: hit.cuisine?.[0] || '',
            cuisines: hit.cuisine || [],
            priceRange: hit.price_range_id || 0,
            rating: hit.rating?.average || 0,
            reviewCount: hit.rating?.count,
            imageUrl: hit.images?.[0],
        };
    }
    mapToTimeSlot(slot) {
        return {
            slotId: String(slot.config.id),
            platform: this.name,
            time: slot.date.start,
            endTime: slot.date.end,
            type: slot.config.type,
            token: slot.config.token,
            cancellationFee: slot.payment?.cancellation_fee,
            depositFee: slot.payment?.deposit_fee,
        };
    }
}
// Singleton instance
export const resyClient = new ResyPlatformClient();

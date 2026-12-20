import { Impit } from 'impit';
import { BasePlatformClient, createRestaurantId } from './base.js';
import { getCredential, setCredentials } from '../credentials.js';
import { setupHint } from '../setup-hint.js';
import { cache, CacheKeys, CacheTTL } from '../services/cache.js';
import { rateLimiter } from '../services/rate-limiter.js';
const GQL_URL = 'https://www.opentable.com/dapi/fe/gql';
const BOOKING_URL = 'https://www.opentable.com/dapi/booking/make-reservation';
// OpenTable's pages no longer set window.__CSRF_TOKEN__, and its own frontend
// sends this literal string in the x-csrf-token header. Match it.
const NO_CSRF_TOKEN = 'undefined';
// OpenTable's bot protection rejects API calls that lack the client-hint
// headers a real Chrome sends, so the client sends a full browser header set.
// The user agent can be replaced with the one from the browser the cookies
// came from, by setting OPENTABLE_USER_AGENT.
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
export function browserHeaders(userAgent) {
    // The client hints below describe Chrome, so any other browser's user agent
    // would contradict them. Fall back to the default in that case.
    if (!/Chrome\/\d+/.test(userAgent) || /Edg\/|OPR\//.test(userAgent))
        userAgent = DEFAULT_USER_AGENT;
    const major = userAgent.match(/Chrome\/(\d+)/)[1];
    const platform = /Windows/.test(userAgent) ? 'Windows' : /Linux|X11/.test(userAgent) ? 'Linux' : 'macOS';
    return {
        'User-Agent': userAgent,
        'Accept': '*/*',
        'sec-ch-ua': `"Chromium";v="${major}", "Not/A)Brand";v="8"`,
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': `"${platform}"`,
    };
}
// Default persisted query hashes -- overridden via the set_opentable_hashes tool when stale
const DEFAULT_HASHES = {
    Autocomplete: 'fe1d118abd4c227750693027c2414d43014c2493f64f49bcef5a65274ce9c3c3',
    RestaurantsAvailability: '9d41be178447f0688ceebc509e9e1d8b68c48c02e37a6a5fe313a8231975a4a0',
};
// City coordinates for search
const CITY_COORDS = {
    'austin': { lat: 30.2672, lng: -97.7431 },
    'new york': { lat: 40.7128, lng: -74.0060 },
    'nyc': { lat: 40.7128, lng: -74.0060 },
    'los angeles': { lat: 34.0522, lng: -118.2437 },
    'chicago': { lat: 41.8781, lng: -87.6298 },
    'san francisco': { lat: 37.7749, lng: -122.4194 },
    'miami': { lat: 25.7617, lng: -80.1918 },
    'seattle': { lat: 47.6062, lng: -122.3321 },
    'houston': { lat: 29.7604, lng: -95.3698 },
    'dallas': { lat: 32.7767, lng: -96.7970 },
    'denver': { lat: 39.7392, lng: -104.9903 },
};
function getCityCoords(location) {
    const lower = location.toLowerCase();
    for (const [city, coords] of Object.entries(CITY_COORDS)) {
        if (lower.includes(city))
            return coords;
    }
    return { lat: 30.2672, lng: -97.7431 };
}
export function noAvailabilityRecord(id) {
    return `OpenTable returned no availability record for restaurant ${id}. It may be closed or not take online reservations.`;
}
export class OpenTablePlatformClient extends BasePlatformClient {
    name = 'opentable';
    client;
    constructor() {
        super();
        this.client = new Impit({ browser: 'chrome' });
    }
    /**
     * Load session from stored credentials. Session includes:
     * - cookies: full cookie string for OT requests
     * - csrfToken: x-csrf-token value; the literal "undefined" unless one was stored
     * - hashes: persisted query hashes (optional override)
     * - authCookie: authCke value for booking (optional, separate from session cookies)
     */
    async getSession() {
        // Read the store every time: the session is written by the setup script,
        // a separate process, and a cached copy would outlive a refresh.
        const [cookies, csrfToken, hashesJson, authCookie, userAgent] = await Promise.all([
            getCredential('opentable-cookies'),
            getCredential('opentable-csrf'),
            getCredential('opentable-hashes'),
            getCredential('opentable-auth-cookie'),
            getCredential('opentable-user-agent'),
        ]);
        if (!cookies)
            return null;
        let hashes = { ...DEFAULT_HASHES };
        if (hashesJson) {
            try {
                hashes = { ...hashes, ...JSON.parse(hashesJson) };
            }
            catch {
                // Ignore malformed stored hashes; defaults still apply
            }
        }
        return { cookies, csrfToken: csrfToken || NO_CSRF_TOKEN, hashes, authCookie, userAgent: userAgent || DEFAULT_USER_AGENT };
    }
    /**
     * Store a new session. Called by the setup script.
     */
    async setSession(cookies, csrfToken, hashes, authCookie, userAgent = null) {
        await setCredentials({
            'opentable-cookies': cookies,
            'opentable-csrf': csrfToken || NO_CSRF_TOKEN,
            'opentable-hashes': hashes ? JSON.stringify(hashes) : undefined,
            'opentable-auth-cookie': authCookie || undefined,
            'opentable-user-agent': userAgent || undefined,
        });
    }
    /**
     * Override persisted query hashes. These identify OpenTable's GraphQL
     * queries and are not secret. New values are merged over stored ones.
     */
    async setHashes(hashes) {
        let stored = {};
        const existing = await getCredential('opentable-hashes');
        if (existing) {
            try {
                stored = JSON.parse(existing);
            }
            catch {
                // Replace malformed stored hashes
            }
        }
        await setCredentials({ 'opentable-hashes': JSON.stringify({ ...stored, ...hashes }) });
    }
    getHeaders(session) {
        return {
            'Content-Type': 'application/json',
            ...browserHeaders(session.userAgent),
            'ot-page-group': 'seo-landing-home',
            'ot-page-type': 'home',
            'Origin': 'https://www.opentable.com',
            'Referer': 'https://www.opentable.com/',
            'x-csrf-token': session.csrfToken,
            'Cookie': session.cookies,
        };
    }
    async gql(operationName, variables) {
        const session = await this.getSession();
        if (!session) {
            throw new Error(`OpenTable session not set up. ${setupHint('opentable')}`);
        }
        if (!await rateLimiter.acquire(this.name)) {
            throw new Error('Rate limited. Please try again later.');
        }
        const hash = session.hashes[operationName];
        if (!hash)
            throw new Error(`Unknown operation: ${operationName}`);
        const doFetch = () => this.client.fetch(`${GQL_URL}?optype=query&opname=${operationName}`, {
            method: 'POST',
            headers: this.getHeaders(session),
            body: JSON.stringify({
                operationName,
                variables,
                extensions: {
                    persistedQuery: { version: 1, sha256Hash: hash },
                },
            }),
        });
        const response = await doFetch();
        // No retry on 403: it comes from OpenTable's bot protection, and repeating
        // a blocked request extends the block.
        if (response.status === 403) {
            throw new Error(`OpenTable blocked the request (403). Either it is rate limiting this session (wait 15 minutes or more before trying again) or the browser session has expired. ${setupHint('opentable')}`);
        }
        if (response.status === 409) {
            throw new Error(`OpenTable no longer recognises the stored query hash for ${operationName}. Pass the current hash to set_opentable_hashes.`);
        }
        if (!response.ok) {
            throw new Error(`OpenTable API returned ${response.status}`);
        }
        const data = await response.json();
        if (data?.errors?.length > 0) {
            const err = data.errors[0];
            if (err.message?.includes('PersistedQueryNotFound')) {
                throw new Error(`OpenTable persisted query hash expired for ${operationName}. Pass the current hash to set_opentable_hashes.`);
            }
            throw new Error(`OpenTable GraphQL error: ${err.message}`);
        }
        return data;
    }
    async search(query) {
        const coords = getCityCoords(query.location);
        try {
            const data = await this.gql('Autocomplete', {
                term: query.query,
                latitude: coords.lat,
                longitude: coords.lng,
                covers: query.partySize || 2,
            });
            const results = data?.data?.autocomplete?.autocompleteResults || [];
            // Filter to restaurants only (exclude locations, cuisines, etc.)
            const restaurants = results.filter((r) => r.type === 'Restaurant');
            return restaurants.map((r) => this.mapToRestaurant(r));
        }
        catch (error) {
            console.error('OpenTable search error:', error instanceof Error ? error.message : error);
            return [];
        }
    }
    async getAvailability(id, date, partySize, requestedTime = '19:00') {
        const numericId = this.numericId(id);
        const slots = (await this.getAvailabilityMany([numericId], date, partySize, requestedTime)).get(numericId);
        if (!slots)
            throw new Error(noAvailabilityRecord(numericId));
        return slots;
    }
    /**
     * Availability for several restaurants in one request. OpenTable's query
     * takes a list of restaurants, and its bot protection counts requests, so
     * one batched call is much safer than one call per restaurant.
     *
     * A restaurant OpenTable returns no record for (it answers null for one it
     * cannot serve, such as a closed restaurant) is left out of the map, so the
     * caller can report it instead of showing it as fully booked.
     */
    async getAvailabilityMany(ids, date, partySize, requestedTime = '19:00') {
        const numericIds = [...new Set(ids.map((id) => this.numericId(id)))];
        const result = new Map();
        const missing = [];
        for (const id of numericIds) {
            const cached = cache.get(CacheKeys.availability(this.name, id, date, partySize));
            if (cached)
                result.set(id, cached);
            else
                missing.push(id);
        }
        if (missing.length === 0)
            return result;
        try {
            const data = await this.gql('RestaurantsAvailability', {
                onlyPop: false,
                forwardDays: 0,
                requireTimes: true,
                requireTypes: ['Standard', 'Experience'],
                restaurantIds: missing,
                date,
                time: requestedTime,
                partySize,
                databaseRegion: 'NA',
            });
            // Slot offsets are relative to the requested time
            const [baseH, baseM] = requestedTime.split(':').map(Number);
            const baseMinutes = baseH * 60 + baseM;
            const byId = new Map();
            for (const avail of data?.data?.availability ?? []) {
                if (avail)
                    byId.set(Number(avail.restaurantId), avail);
            }
            for (const id of missing) {
                // A single-restaurant answer may omit restaurantId; fall back to position
                const avail = byId.get(id) ?? (missing.length === 1 ? data?.data?.availability?.[0] : undefined);
                if (!avail)
                    continue;
                const slots = [];
                for (const day of avail?.availabilityDays ?? []) {
                    for (const slot of (day.slots || [])) {
                        if (!slot.isAvailable)
                            continue;
                        const time = this.offsetToTime(baseMinutes + (slot.timeOffsetMinutes || 0));
                        slots.push({
                            slotId: slot.slotHash || `ot-${id}-${date}-${time}`,
                            platform: this.name,
                            time,
                            type: slot.type || 'Standard',
                            token: slot.slotAvailabilityToken || undefined,
                        });
                    }
                }
                cache.set(CacheKeys.availability(this.name, id, date, partySize), slots, CacheTTL.AVAILABILITY);
                result.set(id, slots);
            }
            return result;
        }
        catch (error) {
            // Report the failure. Returning no slots here would read as "fully booked".
            console.error('OpenTable availability error:', error instanceof Error ? error.message : error);
            throw error;
        }
    }
    numericId(id) {
        return typeof id === 'string' ? parseInt(this.extractId(id), 10) : id;
    }
    async getDetails(_id) {
        // OpenTable GraphQL has no clean details endpoint
        return null;
    }
    async makeReservation(params) {
        const session = await this.getSession();
        if (!session) {
            return {
                success: false,
                platform: this.name,
                error: `OpenTable session not set up. ${setupHint('opentable')}`,
            };
        }
        if (!session.authCookie) {
            return {
                success: false,
                platform: this.name,
                error: `OpenTable booking needs a signed-in session (the authCke cookie). ${setupHint('opentable')}`,
            };
        }
        const numericId = parseInt(this.extractId(params.restaurantId), 10);
        try {
            const headers = this.getHeaders(session);
            headers['Cookie'] = `${session.cookies}; authCke=${session.authCookie}`;
            const response = await this.client.fetch(BOOKING_URL, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    restaurantId: numericId,
                    slotHash: params.slotId,
                    slotAvailabilityToken: params.token,
                    partySize: params.partySize,
                    date: params.date,
                }),
            });
            const responseData = await response.json();
            if (responseData?.confirmationNumber) {
                cache.invalidate(`availability:${this.name}:*`);
                return {
                    success: true,
                    platform: this.name,
                    reservationId: responseData.confirmationNumber,
                    confirmationDetails: `OpenTable reservation confirmed! Confirmation: ${responseData.confirmationNumber}`,
                };
            }
            return {
                success: false,
                platform: this.name,
                error: responseData?.error || 'Booking failed -- unexpected response',
            };
        }
        catch (error) {
            const msg = error instanceof Error ? error.message : 'Booking failed';
            if (msg.includes('403') || msg.includes('401') || msg.includes('409')) {
                return {
                    success: false,
                    platform: this.name,
                    error: `OpenTable session expired. ${setupHint('opentable')}`,
                };
            }
            return { success: false, platform: this.name, error: msg };
        }
    }
    async isAvailable() {
        // OT requires browser-injected session cookies; available = session injected.
        const session = await this.getSession();
        return session !== null;
    }
    async isAuthenticated() {
        const session = await this.getSession();
        return !!session?.authCookie;
    }
    // Helper: map OT autocomplete result to Restaurant interface
    mapToRestaurant(r) {
        return {
            id: createRestaurantId(this.name, r.id),
            platform: this.name,
            platformId: Number(r.id),
            name: r.name,
            location: r.metroName || '',
            neighborhood: r.neighborhoodName || '',
            cuisine: '',
            cuisines: [],
            priceRange: 0,
            rating: 0,
        };
    }
    // Helper: convert minutes from midnight to HH:MM
    offsetToTime(minutes) {
        if (minutes === undefined || minutes === null)
            return '';
        const h = Math.floor(minutes / 60);
        const m = minutes % 60;
        return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}`;
    }
}
// Singleton instance
export const openTableClient = new OpenTablePlatformClient();

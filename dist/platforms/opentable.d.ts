import { BasePlatformClient } from './base.js';
import type { PlatformName, Restaurant, RestaurantDetails, TimeSlot, ReservationParams, ReservationResult, SearchQuery } from '../types/restaurant.js';
export declare function browserHeaders(userAgent: string): Record<string, string>;
/**
 * Browser session entered through `npm run setup -- opentable`.
 * OpenTable sits behind Akamai, so requests must carry real browser cookies
 * and the page's CSRF token; impit supplies a matching Chrome TLS fingerprint.
 */
export interface OpenTableSession {
    cookies: string;
    csrfToken: string;
    hashes: Record<string, string>;
    authCookie: string | null;
    userAgent: string;
}
export declare function noAvailabilityRecord(id: number | string): string;
export declare class OpenTablePlatformClient extends BasePlatformClient {
    readonly name: PlatformName;
    private client;
    constructor();
    /**
     * Load session from stored credentials. Session includes:
     * - cookies: full cookie string for OT requests
     * - csrfToken: x-csrf-token value; the literal "undefined" unless one was stored
     * - hashes: persisted query hashes (optional override)
     * - authCookie: authCke value for booking (optional, separate from session cookies)
     */
    getSession(): Promise<OpenTableSession | null>;
    /**
     * Store a new session. Called by the setup script.
     */
    setSession(cookies: string, csrfToken: string | null, hashes: Record<string, string> | null, authCookie: string | null, userAgent?: string | null): Promise<void>;
    /**
     * Override persisted query hashes. These identify OpenTable's GraphQL
     * queries and are not secret. New values are merged over stored ones.
     */
    setHashes(hashes: Record<string, string>): Promise<void>;
    private getHeaders;
    private gql;
    search(query: SearchQuery): Promise<Restaurant[]>;
    getAvailability(id: string | number, date: string, partySize: number, requestedTime?: string): Promise<TimeSlot[]>;
    /**
     * Availability for several restaurants in one request. OpenTable's query
     * takes a list of restaurants, and its bot protection counts requests, so
     * one batched call is much safer than one call per restaurant.
     *
     * A restaurant OpenTable returns no record for (it answers null for one it
     * cannot serve, such as a closed restaurant) is left out of the map, so the
     * caller can report it instead of showing it as fully booked.
     */
    getAvailabilityMany(ids: Array<string | number>, date: string, partySize: number, requestedTime?: string): Promise<Map<number, TimeSlot[]>>;
    private numericId;
    getDetails(_id: string | number): Promise<RestaurantDetails | null>;
    makeReservation(params: ReservationParams): Promise<ReservationResult>;
    isAvailable(): Promise<boolean>;
    isAuthenticated(): Promise<boolean>;
    mapToRestaurant(r: any): Restaurant;
    offsetToTime(minutes: number | undefined | null): string;
}
export declare const openTableClient: OpenTablePlatformClient;

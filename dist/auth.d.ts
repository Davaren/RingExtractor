import { RingApi } from "ring-client-api";
export declare function getTokenFilePath(cwd?: string): string;
export declare function loadRefreshToken(cwd?: string): Promise<string>;
export declare function persistRefreshToken(token: string, cwd?: string): Promise<void>;
export declare function createRingApi(cwd?: string): Promise<RingApi>;

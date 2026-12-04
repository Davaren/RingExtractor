import { promises as fs } from "node:fs";
import path from "node:path";
import { RingApi } from "ring-client-api";
const TOKEN_FILE = ".ring-token";
export function getTokenFilePath(cwd = process.cwd()) {
    return path.join(cwd, TOKEN_FILE);
}
export async function loadRefreshToken(cwd = process.cwd()) {
    const tokenPath = getTokenFilePath(cwd);
    try {
        const fromFile = (await fs.readFile(tokenPath, "utf8")).trim();
        if (fromFile) {
            return fromFile;
        }
    }
    catch (error) {
        const err = error;
        if (err.code !== "ENOENT") {
            throw new Error(`Failed to read refresh token from ${tokenPath}: ${err.message}`);
        }
    }
    const fromEnv = process.env.RING_REFRESH_TOKEN?.trim();
    if (!fromEnv) {
        throw new Error("No Ring refresh token found. Set RING_REFRESH_TOKEN in .env or run: npx -p ring-client-api ring-auth-cli");
    }
    return fromEnv;
}
export async function persistRefreshToken(token, cwd = process.cwd()) {
    const tokenPath = getTokenFilePath(cwd);
    await fs.writeFile(tokenPath, token, { encoding: "utf8", mode: 0o600 });
}
export async function createRingApi(cwd = process.cwd()) {
    const refreshToken = await loadRefreshToken(cwd);
    const ringApi = new RingApi({ refreshToken });
    ringApi.onRefreshTokenUpdated.subscribe(async ({ newRefreshToken }) => {
        try {
            await persistRefreshToken(newRefreshToken, cwd);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.error(`Failed to persist updated Ring refresh token: ${message}`);
        }
    });
    return ringApi;
}
//# sourceMappingURL=auth.js.map
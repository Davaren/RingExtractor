import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { RingApi } from "ring-client-api";
import type { AuthTokenResponse } from "ring-client-api";
import { RingRestClient } from "ring-client-api/rest-client";
import { promptPassword, promptText } from "./prompt.js";

const TOKEN_FILE = ".ring-token";

export interface EmailPasswordCredentials {
  email: string;
  password: string;
}

export interface AuthOptions {
  email?: string;
  password?: string;
  /** Force email/password login even if a refresh token already exists. */
  forceLogin?: boolean;
  cwd?: string;
}

export type TwoFactorMethod = "sms" | "email" | "totp" | "unknown";

export type ProgrammaticLoginResult =
  | { status: "authenticated"; refreshToken: string }
  | {
      status: "needs_2fa";
      sessionId: string;
      prompt: string;
      method: TwoFactorMethod;
      phone?: string;
    };

interface Pending2faSession {
  restClient: RingRestClient;
  createdAt: number;
}

const pending2faSessions = new Map<string, Pending2faSession>();
const PENDING_2FA_TTL_MS = 10 * 60 * 1000;

function prunePending2faSessions(): void {
  const now = Date.now();
  for (const [id, session] of pending2faSessions) {
    if (now - session.createdAt > PENDING_2FA_TTL_MS) {
      pending2faSessions.delete(id);
    }
  }
}

export function getTokenFilePath(cwd: string = process.cwd()): string {
  return path.join(cwd, TOKEN_FILE);
}

export async function loadRefreshToken(
  cwd: string = process.cwd(),
): Promise<string | null> {
  const tokenPath = getTokenFilePath(cwd);

  try {
    const fromFile = (await fs.readFile(tokenPath, "utf8")).trim();
    if (fromFile) {
      return fromFile;
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== "ENOENT") {
      throw new Error(
        `Failed to read refresh token from ${tokenPath}: ${err.message}`,
      );
    }
  }

  const fromEnv = process.env.RING_REFRESH_TOKEN?.trim();
  return fromEnv || null;
}

export async function persistRefreshToken(
  token: string,
  cwd: string = process.cwd(),
): Promise<void> {
  const tokenPath = getTokenFilePath(cwd);
  await fs.writeFile(tokenPath, token, { encoding: "utf8", mode: 0o600 });
}

export async function clearRefreshToken(
  cwd: string = process.cwd(),
): Promise<void> {
  const tokenPath = getTokenFilePath(cwd);
  try {
    await fs.unlink(tokenPath);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== "ENOENT") {
      throw error;
    }
  }
}

async function resolveCredentials(
  options: AuthOptions,
): Promise<EmailPasswordCredentials> {
  let email =
    options.email?.trim() ||
    process.env.RING_EMAIL?.trim() ||
    process.env.RING_USERNAME?.trim() ||
    "";
  let password =
    options.password?.trim() || process.env.RING_PASSWORD?.trim() || "";

  if (!email) {
    email = await promptText("Ring email: ");
  }
  if (!password) {
    password = await promptPassword("Ring password: ");
  }

  if (!email || !password) {
    throw new Error("Email and password are required to log in to Ring");
  }

  return { email, password };
}

async function getAuthWith2fa(
  restClient: RingRestClient,
): Promise<AuthTokenResponse> {
  console.log(
    restClient.promptFor2fa ||
      "Please enter the 2FA code sent to your phone/email",
  );

  for (;;) {
    const code = await promptText("2FA code: ");
    if (!code) {
      console.log("2FA code is required. Please try again.");
      continue;
    }

    try {
      return await restClient.getAuth(code);
    } catch {
      console.log(
        restClient.promptFor2fa || "Incorrect 2FA code. Please try again.",
      );
    }
  }
}

function extract2faDetails(error: unknown): {
  method: TwoFactorMethod;
  phone?: string;
} {
  const withCause = error as { cause?: { response?: { body?: unknown } } };
  const body = withCause.cause?.response?.body;

  if (body && typeof body === "object" && body !== null && "tsv_state" in body) {
    const tsvState = String((body as { tsv_state?: unknown }).tsv_state);
    const phone = (body as { phone?: unknown }).phone;
    const method: TwoFactorMethod =
      tsvState === "sms" || tsvState === "email" || tsvState === "totp"
        ? tsvState
        : "unknown";
    return {
      method,
      phone: typeof phone === "string" ? phone : undefined,
    };
  }

  return { method: "unknown" };
}

function build2faPrompt(method: TwoFactorMethod, phone?: string): string {
  if (method === "sms") {
    return phone
      ? `Enter the SMS code sent to ${phone}.`
      : "Enter the SMS code Ring just texted you.";
  }
  if (method === "email") {
    return "Enter the verification code Ring emailed you.";
  }
  if (method === "totp") {
    return (
      "Ring is asking for an authenticator app code. To use SMS instead, open " +
      "the Ring app → Account Settings → Two-factor authentication, switch to " +
      "Text Message, then sign in again."
    );
  }
  return "Enter the SMS verification code Ring sent to your phone.";
}

/**
 * Non-interactive login for the web API. Returns needs_2fa instead of prompting.
 * Ring chooses the 2FA channel from account settings (sms | email | totp).
 */
export async function loginProgrammatic(
  credentials: EmailPasswordCredentials,
  cwd: string = process.cwd(),
): Promise<ProgrammaticLoginResult> {
  prunePending2faSessions();

  const restClient = new RingRestClient({
    email: credentials.email,
    password: credentials.password,
  });

  try {
    const auth = await restClient.getCurrentAuth();
    await persistRefreshToken(auth.refresh_token, cwd);
    return { status: "authenticated", refreshToken: auth.refresh_token };
  } catch (error) {
    if (!restClient.promptFor2fa) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Ring login failed: ${message}`);
    }

    const details = extract2faDetails(error);
    const sessionId = randomUUID();
    pending2faSessions.set(sessionId, {
      restClient,
      createdAt: Date.now(),
    });

    return {
      status: "needs_2fa",
      sessionId,
      method: details.method,
      phone: details.phone,
      prompt: build2faPrompt(details.method, details.phone),
    };
  }
}

export async function complete2faLogin(
  sessionId: string,
  code: string,
  cwd: string = process.cwd(),
): Promise<string> {
  prunePending2faSessions();

  const session = pending2faSessions.get(sessionId);
  if (!session) {
    throw new Error("2FA session expired or not found. Please log in again.");
  }

  const trimmed = code.trim();
  if (!trimmed) {
    throw new Error("2FA code is required");
  }

  try {
    const auth = await session.restClient.getAuth(trimmed);
    pending2faSessions.delete(sessionId);
    await persistRefreshToken(auth.refresh_token, cwd);
    return auth.refresh_token;
  } catch {
    throw new Error(
      session.restClient.promptFor2fa ||
        "Incorrect 2FA code. Please try again.",
    );
  }
}

/**
 * Log in with email/password (and 2FA when required), then return a refresh token.
 * Prompts on the terminal when credentials/2FA are missing.
 */
export async function loginWithEmailPassword(
  options: AuthOptions = {},
): Promise<string> {
  const cwd = options.cwd ?? process.cwd();
  const { email, password } = await resolveCredentials(options);
  const restClient = new RingRestClient({ email, password });

  const auth = await restClient.getCurrentAuth().catch(async (error) => {
    if (restClient.promptFor2fa) {
      return getAuthWith2fa(restClient);
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Ring login failed: ${message}`);
  });

  await persistRefreshToken(auth.refresh_token, cwd);
  return auth.refresh_token;
}

function attachTokenPersistence(ringApi: RingApi, cwd: string): void {
  ringApi.onRefreshTokenUpdated.subscribe(async ({ newRefreshToken }) => {
    try {
      await persistRefreshToken(newRefreshToken, cwd);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Failed to persist updated Ring refresh token: ${message}`);
    }
  });
}

let pushReceiverDisabled = false;

/**
 * Ring push notifications are not needed for extract/history, and broken FCM
 * decrypts can abort the Node process. Disable registration for this app.
 */
function disableRingPushReceiver(): void {
  if (pushReceiverDisabled) {
    return;
  }
  const proto = RingApi.prototype as RingApi & {
    registerPushReceiver?: (...args: unknown[]) => Promise<void>;
  };
  proto.registerPushReceiver = async () => undefined;
  pushReceiverDisabled = true;
}

function hasCredentialInputs(options: AuthOptions): boolean {
  return Boolean(
    options.email ||
      options.password ||
      process.env.RING_EMAIL?.trim() ||
      process.env.RING_USERNAME?.trim() ||
      process.env.RING_PASSWORD?.trim(),
  );
}

export async function createRingApi(
  options: AuthOptions = {},
): Promise<RingApi> {
  const cwd = options.cwd ?? process.cwd();
  const usePasswordLogin = options.forceLogin || hasCredentialInputs(options);

  let refreshToken: string | null = null;
  if (!usePasswordLogin) {
    refreshToken = await loadRefreshToken(cwd);
  }

  if (!refreshToken) {
    if (usePasswordLogin) {
      console.log("Logging in with email/password...");
    } else {
      console.log(
        "No saved refresh token found. Logging in with email/password...",
      );
    }
    refreshToken = await loginWithEmailPassword({ ...options, cwd });
    console.log(`Saved refresh token to ${getTokenFilePath(cwd)}`);
  }

  disableRingPushReceiver();
  const ringApi = new RingApi({ refreshToken });
  attachTokenPersistence(ringApi, cwd);
  return ringApi;
}

export async function createRingApiFromStoredToken(
  cwd: string = process.cwd(),
): Promise<RingApi> {
  const refreshToken = await loadRefreshToken(cwd);
  if (!refreshToken) {
    throw new Error("Not authenticated. Log in first.");
  }
  disableRingPushReceiver();
  const ringApi = new RingApi({ refreshToken });
  attachTokenPersistence(ringApi, cwd);
  return ringApi;
}

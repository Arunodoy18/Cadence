import { getServerSession } from 'next-auth';
import { decode, encode } from 'next-auth/jwt';
import { headers } from 'next/headers';
import { authOptions } from '@/app/api/auth/[...nextauth]/options';
import { NextResponse, type NextRequest } from 'next/server';
import { sessionVersionOf, type AuthedUser } from '@/lib/credentials';

type SessionUser = { id: string; email: string; name: string; plan: string; sessionVersion?: number };

const MAX_AGE = 30 * 24 * 60 * 60; // 30 days, same as the web session

// What the native app gets back after any successful sign-in.
export async function issueToken({ sessionVersion, ...user }: AuthedUser) {
  const token = await encode({
    token: { sub: user.id, userId: user.id, email: user.email, name: user.name, plan: user.plan, sessionVersion },
    secret: process.env.NEXTAUTH_SECRET!,
    maxAge: MAX_AGE,
  });
  return { token, user };
}

// Netlify sets x-nf-client-connection-ip; fall back to the first x-forwarded-for hop.
export function clientIp(req: NextRequest) {
  return (req.headers.get('x-nf-client-connection-ip') || req.headers.get('x-forwarded-for') || 'unknown').split(',')[0].trim();
}

export async function getSession() {
  return await getServerSession(authOptions);
}

// The native app has no cookie jar to lean on (its UI is served from a
// different origin than this API), so it authenticates with a signed JWT in
// an Authorization: Bearer header. Web/session-cookie auth still works.
async function getBearerUser(): Promise<SessionUser | null> {
  const authorization = (await headers()).get('authorization');
  if (!authorization?.toLowerCase().startsWith('bearer ')) return null;
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) return null;
  try {
    const token = await decode({ token: authorization.slice(7).trim(), secret });
    if (!token?.userId) return null;
    return {
      id: token.userId as string,
      email: (token.email as string) || '',
      name: (token.name as string) || '',
      plan: 'free',
      sessionVersion: token.sessionVersion as number | undefined,
    };
  } catch {
    return null;
  }
}

const unauthorized = () => ({ error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }), user: null });

// A signed token proves who you were when you signed in — not that the account still exists, or
// that the password hasn't been reset since. Without this check, a deleted user's token (or a
// thief's) would keep working for the rest of its 30 days.
async function checked({ sessionVersion, ...user }: SessionUser) {
  if (!/^[0-9a-f-]{36}$/i.test(user.id)) return unauthorized();
  // Tokens issued before session versions existed carry none: they count as 0.
  return (await sessionVersionOf(user.id)) === (sessionVersion ?? 0) ? { error: null, user } : unauthorized();
}

export async function requireAuth() {
  const bearerUser = await getBearerUser();
  if (bearerUser) return checked(bearerUser);

  const session = await getSession();
  if (!session?.user) return unauthorized();
  return checked(session.user as unknown as SessionUser);
}

// Kept as a named export so the (many) call sites don't change. Plan limits are enforced
// separately, per feature, in usage.ts.
export const requirePlus = requireAuth;

import { NextRequest, NextResponse } from 'next/server';
import { AuthError } from '@/lib/credentials';
import { clientIp } from '@/lib/auth';
import { hitLimit } from '@/lib/usage';
import { requestReset, resetConfigured } from '@/lib/passwordReset';

// Step 1 of "Forgot password?": email a one-time code.
export async function POST(req: NextRequest) {
  try {
    if (!resetConfigured()) {
      console.error('password reset: RESEND_API_KEY or NEXTAUTH_SECRET is not set');
      return NextResponse.json({ error: 'Password reset isn’t available right now. Please try again later.' }, { status: 503 });
    }
    const body = await req.json();
    if (!(await hitLimit(`reset-request-ip:${clientIp(req)}`, 20, 3600))) {
      return NextResponse.json({ error: 'Too many attempts from your network. Please try again later.' }, { status: 429 });
    }
    await requestReset(body?.email);
    return NextResponse.json({ ok: true }); // same answer whether or not the account exists
  } catch (e) {
    if (e instanceof AuthError) return NextResponse.json({ error: e.message }, { status: 400 });
    if (e instanceof SyntaxError) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    console.error('password reset request error:', e);
    return NextResponse.json({ error: 'We couldn’t send the email. Please try again in a moment.' }, { status: 500 });
  }
}

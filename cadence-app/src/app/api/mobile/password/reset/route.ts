import { NextRequest, NextResponse } from 'next/server';
import { AuthError } from '@/lib/credentials';
import { clientIp, issueToken } from '@/lib/auth';
import { hitLimit } from '@/lib/usage';
import { confirmReset } from '@/lib/passwordReset';

// Step 2 of "Forgot password?": check the code, set the new password, sign in.
export async function POST(req: NextRequest) {
  try {
    if (!process.env.NEXTAUTH_SECRET) return NextResponse.json({ error: 'Server is not configured' }, { status: 500 });
    const body = await req.json();
    if (!(await hitLimit(`reset-confirm-ip:${clientIp(req)}`, 60, 3600))) {
      return NextResponse.json({ error: 'Too many attempts from your network. Please try again later.' }, { status: 429 });
    }
    return NextResponse.json(await issueToken(await confirmReset(body?.email, body?.code, body?.password)));
  } catch (e) {
    if (e instanceof AuthError) return NextResponse.json({ error: e.message }, { status: 400 });
    if (e instanceof SyntaxError) return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    console.error('password reset confirm error:', e);
    return NextResponse.json({ error: 'Something went wrong. Please try again.' }, { status: 500 });
  }
}

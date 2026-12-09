import { randomBytes, timingSafeEqual } from 'node:crypto';

/** Local workshop developer access is independent of every user's Phantom session. */
export class DeveloperAccess {
  readonly launchToken = randomBytes(32).toString('hex');
  private readonly sessions = new Map<string, number>();

  login(token: string): string {
    if (
      !/^[a-f0-9]{64}$/.test(token) ||
      !timingSafeEqual(
        Buffer.from(token, 'hex'),
        Buffer.from(this.launchToken, 'hex'),
      )
    )
      throw new Error('Open the private developer launcher on this computer.');
    for (const [session, expires] of this.sessions)
      if (expires <= Date.now()) this.sessions.delete(session);
    const session = randomBytes(32).toString('hex');
    this.sessions.set(session, Date.now() + 3_600_000);
    return session;
  }

  authenticated(token: string): boolean {
    const expires = this.sessions.get(token);
    if (!expires || expires <= Date.now()) {
      this.sessions.delete(token);
      return false;
    }
    return true;
  }

  logout(token: string): void {
    this.sessions.delete(token);
  }
}

import passport from 'passport';
import { ExtractJwt, Strategy as JwtStrategy } from 'passport-jwt';

const cookieExtractor = (req: any) => req?.cookies?.auth_cookie ?? null;

passport.use(
  'jwt-cookie',
  new JwtStrategy(
    {
      jwtFromRequest: ExtractJwt.fromExtractors([cookieExtractor]),
      secretOrKey: 'secret',
    },
    (_payload: any, done: any) => done(null, true),
  ),
);

export function authenticateWith(strategy: string) {
  return passport.authenticate(strategy, { session: false });
}

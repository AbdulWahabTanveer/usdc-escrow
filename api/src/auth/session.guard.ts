import {
  createParamDecorator,
  Inject,
  Injectable,
  SetMetadata,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type { Address } from 'viem';
import { CONFIG, type Config } from '../config.js';
import { ApiError } from '../errors.js';
import { AuthService } from './auth.service.js';

type AuthedRequest = Request & { wallet?: Address };

const PUBLIC = 'public';
export const Public = () => SetMetadata(PUBLIC, true);

/** The signed-in address. */
export const Wallet = createParamDecorator(
  (_: unknown, context: ExecutionContext) => context.switchToHttp().getRequest<AuthedRequest>().wallet,
);

/** On for every route unless it says @Public(). */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AuthService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthedRequest>();
    // SameSite=Lax already keeps the cookie off cross-site posts. This covers sibling subdomains.
    const origin = request.headers.origin;
    if (request.method !== 'GET' && origin && origin !== this.config.WEB_ORIGIN) {
      throw new ApiError(403, 'wrong_origin', 'Requests that change something must come from the web app.');
    }
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, [context.getHandler(), context.getClass()]))
      return true;

    const token = (request.cookies as Record<string, string>)[this.auth.cookieName];
    request.wallet = token ? await this.auth.sessionAddress(token) : undefined;
    if (!request.wallet) throw new ApiError(401, 'signed_out', 'Sign in with your wallet first.');
    return true;
  }
}

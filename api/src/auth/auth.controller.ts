import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { CookieOptions, Request, Response } from 'express';
import type { Address, Hex } from 'viem';
import { z } from 'zod';
import { CONFIG, type Config } from '../config.js';
import { hex } from '../schemas.js';
import { AuthService, SESSION_HOURS } from './auth.service.js';
import { Public, Wallet } from './session.guard.js';

const signInBody = z.object({ message: z.string().max(4000), signature: hex });

@ApiTags('auth')
@Throttle({ default: { limit: 20, ttl: 60_000 } })
@Controller('v1/auth')
export class AuthController {
  private readonly cookie: CookieOptions;

  constructor(
    private readonly auth: AuthService,
    @Inject(CONFIG) config: Config,
  ) {
    this.cookie = { httpOnly: true, sameSite: 'lax', secure: config.NODE_ENV === 'production', path: '/' };
  }

  @Public()
  @Post('nonce')
  async nonce(): Promise<{ nonce: string }> {
    return { nonce: await this.auth.createNonce() };
  }

  @Public()
  @Post('sign-in')
  @HttpCode(200)
  async signIn(
    @Body({ schema: signInBody }) body: z.output<typeof signInBody>,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ address: Address }> {
    const { token, address } = await this.auth.signIn(body.message, body.signature as Hex);
    response.cookie(this.auth.cookieName, token, { ...this.cookie, maxAge: SESSION_HOURS * 3_600_000 });
    return { address };
  }

  @Get('me')
  me(@Wallet() address: Address): { address: Address } {
    return { address };
  }

  @Post('sign-out')
  @HttpCode(204)
  async signOut(@Req() request: Request, @Res({ passthrough: true }) response: Response): Promise<void> {
    await this.auth.signOut((request.cookies as Record<string, string>)[this.auth.cookieName]!);
    response.clearCookie(this.auth.cookieName, this.cookie);
  }
}

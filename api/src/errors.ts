import {
  Catch,
  HttpException,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
  type HttpStatus,
} from '@nestjs/common';
import type { Response } from 'express';

export class ApiError extends HttpException {
  constructor(
    status: HttpStatus,
    readonly code: string,
    detail: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(detail, status);
  }
}

/** Every error leaves as application/problem+json (RFC 9457) with a stable `code`. */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly logger = new Logger('Http');

  catch(error: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    let status = 500;
    let code = 'internal';
    let detail = 'Something went wrong on our side.';
    let extra: Record<string, unknown> = {};

    if (error instanceof ApiError) {
      ({ code, message: detail, extra } = error);
      status = error.getStatus();
    } else if (error instanceof HttpException) {
      status = error.getStatus();
      code = { 400: 'invalid_request', 404: 'not_found', 429: 'rate_limited' }[status] ?? 'http_error';
      detail = error.message;
    } else {
      this.logger.error(error);
    }
    response
      .status(status)
      .type('application/problem+json')
      .send({ status, code, detail, ...extra });
  }
}

import 'reflect-metadata';
import { Module, StandardSchemaValidationPipe, type DynamicModule } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AgreementsController } from './agreements/agreements.controller.js';
import { AgreementsService } from './agreements/agreements.service.js';
import { AuthController } from './auth/auth.controller.js';
import { AuthService } from './auth/auth.service.js';
import { SessionGuard } from './auth/session.guard.js';
import { Chain } from './chain.js';
import { CONFIG, type Config } from './config.js';
import { Db, openDb } from './db.js';
import { ProblemFilter } from './errors.js';
import { HealthController } from './health.controller.js';
import { Jobs } from './jobs.js';
import { Watcher } from './watcher/watcher.js';
import { Dispatcher } from './webhooks/dispatcher.js';
import { WebhooksController } from './webhooks/webhooks.controller.js';

@Module({})
class AppModule {
  static with(config: Config): DynamicModule {
    return {
      module: AppModule,
      // Counts in memory, which is per process. More than one instance needs a shared store.
      imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 300 }])],
      controllers: [AuthController, AgreementsController, WebhooksController, HealthController],
      providers: [
        { provide: CONFIG, useValue: config },
        { provide: Db, useFactory: () => openDb(config.DATABASE_URL) },
        { provide: APP_GUARD, useClass: ThrottlerGuard },
        { provide: APP_GUARD, useClass: SessionGuard },
        Chain,
        AuthService,
        AgreementsService,
        Watcher,
        Dispatcher,
        Jobs,
      ],
    };
  }
}

export async function createApp(config: Config): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.with(config), {
    logger: config.NODE_ENV === 'test' ? ['fatal'] : ['log', 'warn', 'error', 'fatal'],
  });
  app.set('trust proxy', config.TRUST_PROXY);
  app.set('json replacer', (_: string, value: unknown) =>
    typeof value === 'bigint' ? value.toString() : value,
  );
  app.use(helmet());
  app.use(cookieParser());
  app.useGlobalPipes(new StandardSchemaValidationPipe());
  app.useGlobalFilters(new ProblemFilter());
  app.enableShutdownHooks();

  const spec = new DocumentBuilder()
    .setTitle('USDC escrow API')
    .setVersion('1')
    .addCookieAuth('session')
    .build();
  SwaggerModule.setup('docs', app, () => SwaggerModule.createDocument(app, spec));
  return app;
}

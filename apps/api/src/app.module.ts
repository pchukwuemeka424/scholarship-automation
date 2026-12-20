import { Controller, Get, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { InjectConnection, MongooseModule } from '@nestjs/mongoose';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { Connection } from 'mongoose';
import { env } from './config/env';
import { DomainErrorFilter } from './common/errors.filter';
import { AuthGuard, CsrfMiddleware, Public } from './common/http';
import { DatabaseModule } from './database/database.service';
import { AiModule } from './modules/ai/ai.service';
import { AuditModule } from './modules/audit/audit.service';
import { AuthModule } from './modules/auth/auth.module';
import { PrivacyModule } from './modules/privacy/privacy.controller';
import { StorageModule } from './modules/storage/storage.service';
import { FEATURE_MODULES } from './modules/feature-modules';

@Controller('health')
class HealthController {
  constructor(@InjectConnection() private readonly connection: Connection) {}

  @Public()
  @Get()
  health() {
    return {
      status: this.connection.readyState === 1 ? 'ok' : 'degraded',
      mongo: this.connection.readyState === 1 ? 'connected' : 'disconnected',
      time: new Date().toISOString(),
    };
  }
}

@Module({
  imports: [
    MongooseModule.forRootAsync({ useFactory: () => ({ uri: env().MONGODB_URI, autoIndex: false }) }),
    ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: env().RATE_LIMIT_PER_MINUTE }]),
    EventEmitterModule.forRoot({ wildcard: true }),
    DatabaseModule,
    AuditModule,
    StorageModule,
    AiModule,
    PrivacyModule,
    AuthModule,
    ...FEATURE_MODULES,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_FILTER, useClass: DomainErrorFilter },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(CsrfMiddleware).forRoutes('{*path}');
  }
}

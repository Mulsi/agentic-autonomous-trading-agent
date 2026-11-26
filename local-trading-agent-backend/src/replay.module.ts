import { Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import { ConfigModule, SETTINGS } from './config/config.module.js';
import { loggerOptions } from './config/logging.js';
import { secretValues } from './config/secrets.js';
import type { Settings } from './config/settings.js';
import { DbModule } from './db/db.module.js';

/**
 * The replay command's context (M3): AppModule's settings, logger and
 * database, and nothing else. No HTTP client: the replay makes no request.
 */
@Module({
  imports: [
    ConfigModule,
    LoggerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [SETTINGS],
      useFactory: (settings: Settings) => ({
        pinoHttp: loggerOptions(secretValues(settings)),
      }),
    }),
    DbModule,
  ],
})
export class ReplayModule {}

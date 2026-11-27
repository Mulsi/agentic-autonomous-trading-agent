import { Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import { ConfigModule, SETTINGS } from './config/config.module.js';
import { loggerOptions } from './config/logging.js';
import { secretValues } from './config/secrets.js';
import type { Settings } from './config/settings.js';
import { DbModule } from './db/db.module.js';

/**
 * The `trader` CLI's context (M6): AppModule's settings, scrubbing logger
 * and database. No controllers, no HTTP listener.
 */
@Module({
  imports: [
    ConfigModule,
    // Built from the settings parsed once at boot, so the logger scrubs the
    // loaded secret values.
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
export class TraderModule {}

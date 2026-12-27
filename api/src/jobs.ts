import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { CONFIG, type Config } from './config.js';
import { Db } from './db.js';
import { Watcher } from './watcher/watcher.js';
import { Dispatcher } from './webhooks/dispatcher.js';

/** Runs the watcher, then the webhooks it may have queued, then waits. Never two rounds at once. */
@Injectable()
export class Jobs implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly stop = new AbortController();
  private running?: Promise<void>;

  constructor(
    private readonly db: Db,
    private readonly watcher: Watcher,
    private readonly dispatcher: Dispatcher,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.BACKGROUND_JOBS) this.running = this.loop();
  }

  async onModuleDestroy(): Promise<void> {
    this.stop.abort();
    await this.running;
    await this.db.close();
  }

  private async loop(): Promise<void> {
    while (!this.stop.signal.aborted) {
      await this.watcher.tick();
      await this.dispatcher.tick();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.config.POLL_INTERVAL_MS);
        this.stop.signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
      });
    }
  }
}

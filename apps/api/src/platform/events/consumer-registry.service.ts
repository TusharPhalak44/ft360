import { Injectable } from '@nestjs/common';
import type { EventConsumer } from './event-interfaces';

@Injectable()
export class ConsumerRegistry {
  private readonly consumersByName = new Map<string, EventConsumer>();
  private readonly consumersByEventType = new Map<string, EventConsumer[]>();

  registerConsumer(consumer: EventConsumer): void {
    if (!consumer.consumerName || consumer.consumerName.trim().length === 0) {
      throw new Error('Consumer name must be a non-empty string.');
    }
    if (this.consumersByName.has(consumer.consumerName)) {
      throw new Error(
        `Duplicate event consumer registration rejected: "${consumer.consumerName}" is already registered.`,
      );
    }

    this.consumersByName.set(consumer.consumerName, consumer);
    for (const eventType of consumer.subscribedEventTypes) {
      const existing = this.consumersByEventType.get(eventType) ?? [];
      existing.push(consumer);
      this.consumersByEventType.set(eventType, existing);
    }
  }

  unregisterConsumer(consumerName: string): void {
    const consumer = this.consumersByName.get(consumerName);
    if (!consumer) {
      return;
    }
    this.consumersByName.delete(consumerName);
    for (const eventType of consumer.subscribedEventTypes) {
      const list = this.consumersByEventType.get(eventType) ?? [];
      const filtered = list.filter((entry) => entry.consumerName !== consumerName);
      if (filtered.length === 0) {
        this.consumersByEventType.delete(eventType);
      } else {
        this.consumersByEventType.set(eventType, filtered);
      }
    }
  }

  getConsumersForEvent(eventType: string): readonly EventConsumer[] {
    return this.consumersByEventType.get(eventType) ?? [];
  }

  listRegisteredConsumerNames(): readonly string[] {
    return Array.from(this.consumersByName.keys());
  }
}

export const DOMAIN_EVENT_NAME_REGEX =
  /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.v([1-9][0-9]*)$/;

export const UUID_V4_OR_GENERIC_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DomainEventMetadata {
  readonly schemaVersion?: string;
  readonly traceId?: string;
  readonly actorUserId?: string;
  readonly source?: string;
  readonly [key: string]: unknown;
}

export interface DomainEventEnvelope<
  TPayload extends Record<string, unknown> = Record<string, unknown>,
  TEventType extends string = string,
> {
  readonly eventId: string;
  readonly eventType: TEventType;
  readonly eventVersion: number;
  readonly tenantId: string;
  readonly organizationId?: string | null;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly occurredAt: string;
  readonly producerModule: string;
  readonly correlationId: string;
  readonly causationId?: string | null;
  readonly payload: TPayload;
  readonly metadata?: DomainEventMetadata;
}

export function isValidDomainEventName(eventType: string): boolean {
  return DOMAIN_EVENT_NAME_REGEX.test(eventType);
}

export function parseEventTypeVersion(eventType: string): number | null {
  const match = DOMAIN_EVENT_NAME_REGEX.exec(eventType);
  if (!match) {
    return null;
  }
  const version = Number.parseInt(match[1], 10);
  return Number.isInteger(version) && version >= 1 ? version : null;
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isUuidString(value: unknown): value is string {
  return typeof value === 'string' && UUID_V4_OR_GENERIC_REGEX.test(value.trim());
}

export function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return false;
  }
  const parsed = Date.parse(value);
  return !Number.isNaN(parsed);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

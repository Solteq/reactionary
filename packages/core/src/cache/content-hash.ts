import crypto from 'crypto';

export function hashContent(value: unknown): string {
  return crypto.createHash('sha256').update(serialize(value)).digest('hex');
}

function serialize(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'bigint':
      return `${value}n`;
    case 'symbol':
    case 'function':
      return `${typeof value}(${JSON.stringify(String(value))})`;
    case 'object':
      return value === null ? 'null' : serializeObject(value);
    default:
      return String(value);
  }
}

function serializeObject(value: object): string {
  if (Array.isArray(value)) {
    return serializeList(value);
  }
  if (isBuiltIn<Date>(value, 'Date')) {
    return `Date(${value.getTime()})`;
  }
  if (isBuiltIn<Map<unknown, unknown>>(value, 'Map')) {
    const entries = Array.from(value, ([key, item]) => `${serialize(key)}=>${serialize(item)}`);
    return `Map{${entries.sort().join(',')}}`;
  }
  if (isBuiltIn<Set<unknown>>(value, 'Set')) {
    return `Set${serializeList(value)}`;
  }

  const properties = Object.entries(value)
    .map(([key, item]) => `${JSON.stringify(key)}:${serialize(item)}`)
    .sort();
  const content = `{${properties.join(',')}}`;

  return isPlainObject(value)
    ? content
    : `${JSON.stringify(value.constructor?.name)}(${JSON.stringify(String(value))})${content}`;
}

function serializeList(items: Iterable<unknown>): string {
  return `[${Array.from(items, serialize).join(',')}]`;
}

function isBuiltIn<T extends object>(value: object, name: 'Date' | 'Map' | 'Set'): value is T {
  return Object.prototype.toString.call(value) === `[object ${name}]`;
}

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

export type Id<T extends string> = string & { readonly __brand: T };

export function asId<T extends string>(value: string): Id<T> {
  return value as Id<T>;
}

export interface Point {
  x: number;
  y: number;
}

export function distance(a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  return Math.hypot(dx, dy);
}

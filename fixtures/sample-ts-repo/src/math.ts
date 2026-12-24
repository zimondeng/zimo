export function add(a: number, b: number): number {
  return a + b;
}

export function subtract(a: number, b: number): number {
  return a - b;
}

export function multiply(a: number, b: number): number {
  return a * b;
}

export function divide(a: number, b: number): number {
  if (b === 0) {
    throw new RangeError("Cannot divide by zero");
  }
  return a / b;
}

export function clamp(value: number, min: number, max: number): number {
  if (min > max) {
    throw new RangeError("min must be less than or equal to max");
  }
  return Math.min(Math.max(value, min), max);
}

export function average(values: readonly number[]): number {
  if (values.length === 0) {
    throw new RangeError("Cannot compute average of an empty array");
  }
  const sum = values.reduce((acc, current) => acc + current, 0);
  return sum / values.length;
}

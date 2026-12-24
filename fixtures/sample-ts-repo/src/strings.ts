export function slugify(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function capitalize(input: string): string {
  if (input.length === 0) {
    return "";
  }
  return input[0]!.toUpperCase() + input.slice(1);
}

export function truncate(input: string, maxLength: number): string {
  if (maxLength < 0 || !Number.isInteger(maxLength)) {
    throw new RangeError("maxLength must be a non-negative integer");
  }
  if (input.length <= maxLength) {
    return input;
  }
  if (maxLength <= 3) {
    return input.slice(0, maxLength);
  }
  return `${input.slice(0, maxLength - 3)}...`;
}

import { type ClassValue, clsx } from "clsx";

/** Joins class names. The variants never name one property twice, so nothing needs to be merged. */
export function cn(...inputs: ClassValue[]): string {
  return clsx(inputs);
}

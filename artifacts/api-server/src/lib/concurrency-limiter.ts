export function createConcurrencyLimiter(maxConcurrent: number) {
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new RangeError("Concurrency limit must be a positive integer.");
  }

  let activeOperations = 0;
  const waiters: Array<() => void> = [];

  return async function run<T>(operation: () => Promise<T>): Promise<T> {
    if (activeOperations >= maxConcurrent) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    } else {
      activeOperations += 1;
    }

    try {
      return await operation();
    } finally {
      const next = waiters.shift();
      if (next) {
        next();
      } else {
        activeOperations -= 1;
      }
    }
  };
}

function parsePort(
  value: string | undefined,
  variableName: string,
  minimum: number,
): number {
  const normalized = value?.trim();
  if (!normalized || !/^\d+$/u.test(normalized)) {
    throw new Error(
      `${variableName} must be an integer between ${minimum} and 65535.`,
    );
  }

  const port = Number(normalized);
  if (!Number.isSafeInteger(port) || port < minimum || port > 65_535) {
    throw new Error(
      `${variableName} must be an integer between ${minimum} and 65535.`,
    );
  }
  return port;
}

export function parseServerPort(value: string | undefined): number {
  return parsePort(value, "PORT", 1);
}

export function parseLocalBotApiPort(value: string | undefined): number {
  return parsePort(value ?? "18081", "TELEGRAM_LOCAL_API_PORT", 1024);
}

export const DEFAULT_COMPRESSION_CRF_LEVELS = [27, 31, 35, 38] as const;
export const DEFAULT_VIDEO_ENCODING_PRESET = "fast" as const;
const MIN_CRF = 18;
const MAX_CRF = 40;
const MAX_CRF_LEVELS = 8;
const VIDEO_ENCODING_PRESETS = [
  "ultrafast",
  "superfast",
  "veryfast",
  "faster",
  "fast",
  "medium",
  "slow",
  "slower",
  "veryslow",
] as const;

export type VideoEncodingPreset = (typeof VIDEO_ENCODING_PRESETS)[number];

export function parseCrfLevels(
  value: string | undefined,
  fallback: readonly number[] = DEFAULT_COMPRESSION_CRF_LEVELS,
): readonly number[] {
  if (value == null || value.trim() === "") return fallback;

  const parts = value.split(",").map((part) => part.trim());
  if (
    parts.length < 2 ||
    parts.length > MAX_CRF_LEVELS ||
    parts.some((part) => !/^\d{1,2}$/u.test(part))
  ) {
    throw new Error(
      `CRF levels must be 2-${MAX_CRF_LEVELS} comma-separated integers from ${MIN_CRF} to ${MAX_CRF}.`,
    );
  }

  const levels = parts.map(Number);
  if (
    levels.some((level) => level < MIN_CRF || level > MAX_CRF) ||
    levels.some((level, index) => index > 0 && level <= levels[index - 1]!)
  ) {
    throw new Error(
      `CRF levels must be strictly increasing integers from ${MIN_CRF} to ${MAX_CRF}.`,
    );
  }

  return levels;
}

export function parseVideoEncodingPreset(
  value: string | undefined,
): VideoEncodingPreset {
  const preset = value?.trim().toLowerCase();
  if (!preset) return DEFAULT_VIDEO_ENCODING_PRESET;
  for (const allowedPreset of VIDEO_ENCODING_PRESETS) {
    if (allowedPreset === preset) return allowedPreset;
  }
  throw new Error(
    `VIDEO_ENCODING_PRESET must be one of: ${VIDEO_ENCODING_PRESETS.join(", ")}.`,
  );
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /(sk-[A-Za-z0-9_-]{12,})/g,
  /(api[_-]?key\s*[:=]\s*["']?)[^\s"',;]+/gi,
  /(authorization\s*[:=]\s*["']?)[^\s"',;]+/gi,
];

export function redactSecrets(input: string, extraSecrets: readonly string[] = []): string {
  let out = input;
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, prefix?: string) =>
      prefix ? `${prefix}[REDACTED]` : "[REDACTED]",
    );
  }
  return out;
}

export class BoundedTextSink {
  private readonly chunks: string[] = [];
  private totalBytes = 0;
  private truncated = false;

  constructor(private readonly maxBytes: number) {}

  append(text: string): void {
    if (this.truncated || text.length === 0) {
      return;
    }
    const byteLen = Buffer.byteLength(text, "utf8");
    if (this.totalBytes + byteLen <= this.maxBytes) {
      this.chunks.push(text);
      this.totalBytes += byteLen;
      return;
    }
    const remaining = Math.max(0, this.maxBytes - this.totalBytes);
    if (remaining > 0) {
      this.chunks.push(Buffer.from(text, "utf8").subarray(0, remaining).toString("utf8"));
      this.totalBytes = this.maxBytes;
    }
    this.chunks.push("\n[TRUNCATED]\n");
    this.truncated = true;
  }

  toString(): string {
    return this.chunks.join("");
  }

  isTruncated(): boolean {
    return this.truncated;
  }
}

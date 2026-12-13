import { StringDecoder } from "node:string_decoder";

export interface JsonlParseResult {
  line: string;
  parsed?: Record<string, unknown>;
  parseError?: string;
}

/**
 * Incremental LF-only JSONL parser.
 * Follows Pi's JSON mode specification: splits strictly on '\n' (0x0a),
 * strips optional trailing '\r', and never splits on Unicode U+2028/U+2029.
 */
export class IncrementalJsonlParser {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";

  push(chunk: Buffer | string, onRecord: (record: JsonlParseResult) => void): void {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    this.drain(onRecord);
  }

  flush(onRecord: (record: JsonlParseResult) => void): void {
    this.buffer += this.decoder.end();
    this.drain(onRecord);
    if (this.buffer.length > 0) {
      this.emitLine(this.buffer, onRecord);
      this.buffer = "";
    }
  }

  private drain(onRecord: (record: JsonlParseResult) => void): void {
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const rawLine = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      this.emitLine(rawLine, onRecord);
      newlineIndex = this.buffer.indexOf("\n");
    }
  }

  private emitLine(rawLine: string, onRecord: (record: JsonlParseResult) => void): void {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.trim().length === 0) {
      return;
    }
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        onRecord({ line, parsed: parsed as Record<string, unknown> });
      } else {
        onRecord({ line, parseError: "Expected JSON object record" });
      }
    } catch (error) {
      onRecord({
        line,
        parseError: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

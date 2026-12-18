import { describe, expect, it } from "vitest";
import {
  classifyJavaScriptError,
  classifyJavaScriptErrors,
} from "../src/analysis/error-classifier.ts";
import type {
  ErrorSeverity,
  ErrorStatus,
  JavaScriptErrorRecord,
  JavaScriptErrorSource,
} from "../src/shared/types.ts";

function makeErrorRecord(
  overrides: Partial<JavaScriptErrorRecord> = {}
): JavaScriptErrorRecord {
  return {
    id: "err-1",
    fingerprint: "fp-1",
    message: "Something failed",
    source: "uncaught-error",
    timestamp: 1700000000000,
    lastSeenAt: 1700000000000,
    occurrenceCount: 1,
    severity: "High",
    status: "Pending",
    ...overrides,
  };
}

describe("error-classifier", () => {
  describe("built-in JavaScript runtime error classification", () => {
    it("classifies ReferenceError correctly", () => {
      const issue = classifyJavaScriptError(
        makeErrorRecord({
          id: "err-ref",
          errorType: "ReferenceError",
          message: "userSession is not defined",
          filename: "https://app.example.com/main.js",
          lineNumber: 12,
          columnNumber: 5,
          stack:
            "ReferenceError: userSession is not defined\n    at main.js:12:5",
          timestamp: 1700000001000,
          lastSeenAt: 1700000002000,
          occurrenceCount: 3,
        })
      );

      expect(issue.id).toBe("err-ref");
      expect(issue.source).toBe("javascript");
      expect(issue.category).toBe("runtime-error");
      expect(issue.title).toBe("Reference Error");
      expect(issue.message).toBe("userSession is not defined");
      expect(issue.severity).toBe("high");
      expect(issue.status).toBe("pending");
      expect(issue.timestamp).toBe(1700000001000);
      expect(issue.occurrenceCount).toBe(3);
      expect(issue.recommendation).toMatch(/not declared|out of scope/i);
      expect(issue.metadata).toEqual({
        kind: "javascript",
        errorType: "ReferenceError",
        errorSource: "uncaught-error",
        filename: "https://app.example.com/main.js",
        lineNumber: 12,
        columnNumber: 5,
        stack:
          "ReferenceError: userSession is not defined\n    at main.js:12:5",
        firstSeenAt: 1700000001000,
        lastSeenAt: 1700000002000,
      });
    });

    it("classifies TypeError correctly", () => {
      const issue = classifyJavaScriptError(
        makeErrorRecord({
          id: "err-type",
          errorType: "TypeError",
          message: "Cannot read properties of null (reading 'innerHTML')",
        })
      );

      expect(issue.category).toBe("runtime-error");
      expect(issue.title).toBe("Type Error");
      expect(issue.recommendation).toMatch(/incompatible type|null or undefined/i);
      expect(issue.metadata?.kind).toBe("javascript");
      if (issue.metadata?.kind === "javascript") {
        expect(issue.metadata.errorType).toBe("TypeError");
      }
    });

    it("classifies SyntaxError correctly", () => {
      const issue = classifyJavaScriptError(
        makeErrorRecord({
          id: "err-syntax",
          errorType: "SyntaxError",
          message: "Unexpected token '<'",
        })
      );

      expect(issue.category).toBe("runtime-error");
      expect(issue.title).toBe("Syntax Error");
      expect(issue.recommendation).toMatch(/syntax rules|parsed/i);
    });

    it("classifies RangeError, URIError, and EvalError", () => {
      const rangeIssue = classifyJavaScriptError(
        makeErrorRecord({
          errorType: "RangeError",
          message: "Maximum call stack size exceeded",
        })
      );
      const uriIssue = classifyJavaScriptError(
        makeErrorRecord({
          errorType: "URIError",
          message: "URI malformed",
        })
      );
      const evalIssue = classifyJavaScriptError(
        makeErrorRecord({
          errorType: "EvalError",
          message: "Eval failure",
        })
      );

      expect(rangeIssue.title).toBe("Range Error");
      expect(rangeIssue.recommendation).toMatch(/range|recursive/i);

      expect(uriIssue.title).toBe("URI Error");
      expect(uriIssue.recommendation).toMatch(/URI/i);

      expect(evalIssue.title).toBe("Eval Error");
      expect(evalIssue.recommendation).toMatch(/eval\(\)/i);
    });

    it("infers built-in errorType from message prefix when errorType is omitted", () => {
      const issue = classifyJavaScriptError(
        makeErrorRecord({
          errorType: undefined,
          message: "Uncaught ReferenceError: config is not defined",
        })
      );

      expect(issue.title).toBe("Reference Error");
      expect(issue.metadata?.kind).toBe("javascript");
      if (issue.metadata?.kind === "javascript") {
        expect(issue.metadata.errorType).toBe("ReferenceError");
      }
    });
  });

  describe("unhandled Promise rejections", () => {
    it("classifies unhandled Promise rejection without errorType", () => {
      const issue = classifyJavaScriptError(
        makeErrorRecord({
          id: "err-rej-generic",
          source: "unhandled-rejection",
          errorType: undefined,
          message: "Request timed out",
          severity: "Medium",
        })
      );

      expect(issue.source).toBe("javascript");
      expect(issue.category).toBe("unhandled-rejection");
      expect(issue.title).toBe("Unhandled Promise Rejection");
      expect(issue.severity).toBe("medium");
      expect(issue.recommendation).toMatch(/Promise rejected/i);
    });

    it("classifies unhandled Promise rejection with known and generic Error types", () => {
      const knownRej = classifyJavaScriptError(
        makeErrorRecord({
          source: "unhandled-rejection",
          errorType: "TypeError",
          message: "Failed to fetch",
        })
      );
      const plainErrorRej = classifyJavaScriptError(
        makeErrorRecord({
          source: "unhandled-rejection",
          errorType: "Error",
          message: "Promise failed",
        })
      );
      const customRej = classifyJavaScriptError(
        makeErrorRecord({
          source: "unhandled-rejection",
          errorType: "AbortError",
          message: "Aborted",
        })
      );

      expect(knownRej.title).toBe("Unhandled Promise Rejection (TypeError)");
      expect(knownRej.recommendation).toMatch(/Underlying TypeError/i);

      expect(plainErrorRej.title).toBe("Unhandled Promise Rejection");
      expect(customRej.title).toBe("Unhandled Promise Rejection (AbortError)");
    });
  });

  describe("unknown, custom, and fallback errors", () => {
    it("classifies custom non-built-in error types and generic Error fallbacks", () => {
      const customUncaught = classifyJavaScriptError(
        makeErrorRecord({
          errorType: "ValidationError",
          message: "Invalid email format",
        })
      );
      const plainError = classifyJavaScriptError(
        makeErrorRecord({
          errorType: "Error",
          message: "Generic error",
        })
      );
      const unknownError = classifyJavaScriptError(
        makeErrorRecord({
          errorType: undefined,
          message: "Script error.",
        })
      );

      expect(customUncaught.title).toBe("JavaScript Error (ValidationError)");
      expect(customUncaught.recommendation).toMatch(/without a specific built-in/i);

      expect(plainError.title).toBe("Unknown JavaScript Error");
      expect(unknownError.title).toBe("Unknown JavaScript Error");
    });

    it("maps all ErrorSeverity and ErrorStatus values accurately", () => {
      const severities: Array<[ErrorSeverity, string]> = [
        ["Critical", "critical"],
        ["High", "high"],
        ["Medium", "medium"],
        ["Low", "low"],
      ];
      for (const [input, expected] of severities) {
        expect(classifyJavaScriptError(makeErrorRecord({ severity: input })).severity).toBe(
          expected
        );
      }

      const statuses: Array<[ErrorStatus, string]> = [
        ["Pending", "pending"],
        ["Resolved", "resolved"],
      ];
      for (const [input, expected] of statuses) {
        expect(classifyJavaScriptError(makeErrorRecord({ status: input })).status).toBe(
          expected
        );
      }
    });
  });

  describe("sanitization, malformed data, and batch classification", () => {
    it("redacts sensitive credentials from message/stack and strips query/hash from filename", () => {
      const issue = classifyJavaScriptError(
        makeErrorRecord({
          message:
            "Auth failed token=secret123 Bearer abc.def.ghi password=hunter",
          filename:
            "https://cdn.example.com/app.js?api_key=xyz999&v=1#section",
          stack:
            "Error: Bearer topsecret123 cookie=session99\n    at https://cdn.example.com/app.js:1:1",
        })
      );

      expect(issue.message).not.toMatch(/secret123|abc\.def\.ghi|hunter/);
      expect(issue.message).toContain("[REDACTED]");
      if (issue.metadata?.kind === "javascript") {
        expect(issue.metadata.filename).toBe("https://cdn.example.com/app.js");
        expect(issue.metadata.stack).not.toMatch(/topsecret123|session99/);
        expect(issue.metadata.stack).toContain("[REDACTED]");
      }
    });

    it("handles empty, partial, and malformed error fields safely", () => {
      const emptyIssue = classifyJavaScriptError({});
      expect(emptyIssue.source).toBe("javascript");
      expect(emptyIssue.category).toBe("runtime-error");
      expect(emptyIssue.title).toBe("Unknown JavaScript Error");
      expect(emptyIssue.message).toBe("Unknown JavaScript error");
      expect(emptyIssue.severity).toBe("medium");
      expect(emptyIssue.status).toBe("pending");
      expect(emptyIssue.occurrenceCount).toBe(1);
      expect(emptyIssue.id).toMatch(/^js-issue-\d+$/);
      expect(emptyIssue.timestamp).toBeGreaterThan(0);

      const malformed = classifyJavaScriptError({
        id: "   ",
        source: "invalid-source" as JavaScriptErrorSource,
        message: 42 as unknown as string,
        errorType: "   ",
        filename: "   ",
        lineNumber: -10,
        columnNumber: 0,
        stack: "   ",
        timestamp: Number.NaN,
        lastSeenAt: -5,
        occurrenceCount: 0,
        severity: "Invalid" as ErrorSeverity,
        status: "Invalid" as ErrorStatus,
      });

      expect(malformed.category).toBe("runtime-error");
      expect(malformed.message).toBe("Unknown JavaScript error");
      expect(malformed.severity).toBe("medium");
      expect(malformed.status).toBe("pending");
      expect(malformed.occurrenceCount).toBe(1);
      expect(malformed.timestamp).toBeGreaterThan(0);
      expect(malformed.metadata).toEqual({
        kind: "javascript",
        errorType: undefined,
        errorSource: "uncaught-error",
        filename: undefined,
        lineNumber: undefined,
        columnNumber: undefined,
        stack: undefined,
        firstSeenAt: malformed.timestamp,
        lastSeenAt: malformed.timestamp,
      });
    });

    it("truncates fractional line/column/occurrenceCount and classifies record arrays", () => {
      const batch = classifyJavaScriptErrors([
        makeErrorRecord({
          id: "b-1",
          errorType: "TypeError",
          lineNumber: 10.9,
          columnNumber: 4.7,
          occurrenceCount: 2.8,
        }),
        makeErrorRecord({
          id: "b-2",
          source: "unhandled-rejection",
          errorType: "SyntaxError",
        }),
      ]);

      expect(batch).toHaveLength(2);
      expect(batch[0]?.occurrenceCount).toBe(2);
      if (batch[0]?.metadata?.kind === "javascript") {
        expect(batch[0].metadata.lineNumber).toBe(10);
        expect(batch[0].metadata.columnNumber).toBe(4);
      }
      expect(batch[1]?.title).toBe("Unhandled Promise Rejection (SyntaxError)");
    });
  });
});

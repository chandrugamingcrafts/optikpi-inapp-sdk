import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseFetchResponse, parsePopupContent } from '../src/parser';
import { readPlayerTokenClaims } from '../src/playerToken';

const contractDir = resolve(__dirname, '../../contract/fixtures');

function loadFixture<T>(filename: string): T {
  return JSON.parse(readFileSync(resolve(contractDir, filename), 'utf-8')) as T;
}

function assertPartialMatch(actual: unknown, expected: unknown, path = '$'): void {
  if (expected === null) {
    expect(actual ?? null, `${path} should be null or absent`).toBeNull();
    return;
  }
  if (Array.isArray(expected)) {
    expect(Array.isArray(actual), `${path} should be an array`).toBe(true);
    const actualArr = actual as unknown[];
    expect(actualArr.length, `${path} length`).toBe(expected.length);
    expected.forEach((item, index) => {
      assertPartialMatch(actualArr[index], item, `${path}[${index}]`);
    });
    return;
  }
  if (typeof expected === 'object') {
    expect(typeof actual === 'object' && actual !== null, `${path} should be an object`).toBe(true);
    const actualObj = actual as Record<string, unknown>;
    for (const [key, value] of Object.entries(expected as Record<string, unknown>)) {
      assertPartialMatch(actualObj[key], value, `${path}.${key}`);
    }
    return;
  }
  expect(actual, path).toEqual(expected);
}

function encodeBase64Url(input: string): string {
  return Buffer.from(input, 'utf-8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

describe('shared contract fixtures: content-cases.json', () => {
  const fixture = loadFixture<{
    base: Record<string, unknown>;
    cases: Array<{
      name: string;
      content?: unknown;
      set?: Record<string, unknown>;
      remove?: string[];
      expect: Record<string, unknown> | null;
    }>;
  }>('content-cases.json');

  for (const testCase of fixture.cases) {
    it(testCase.name, () => {
      let input: unknown;
      if ('content' in testCase) {
        input = testCase.content;
      } else {
        const copy: Record<string, unknown> = structuredClone(fixture.base);
        if (testCase.set) {
          for (const [k, v] of Object.entries(testCase.set)) {
            copy[k] = v;
          }
        }
        if (testCase.remove) {
          for (const k of testCase.remove) {
            delete copy[k];
          }
        }
        input = copy;
      }

      const parsed = parsePopupContent(input);
      if (testCase.expect === null) {
        expect(parsed).toBeNull();
      } else {
        expect(parsed).not.toBeNull();
        assertPartialMatch(parsed, testCase.expect);
      }
    });
  }
});

describe('shared contract fixtures: fetch-response-cases.json', () => {
  const fixture = loadFixture<{
    cases: Array<{
      name: string;
      response: unknown;
      expectIds: string[];
      expectNextCheckAfterSec: number | null;
    }>;
  }>('fetch-response-cases.json');

  for (const testCase of fixture.cases) {
    it(testCase.name, () => {
      const result = parseFetchResponse(testCase.response);
      expect(result.popups.map((p) => p.id)).toEqual(testCase.expectIds);
      expect(result.nextCheckAfterSec).toBe(testCase.expectNextCheckAfterSec);
    });
  }
});

describe('shared contract fixtures: player-token-cases.json', () => {
  const fixture = loadFixture<{
    cases: Array<{
      name: string;
      payload?: unknown;
      raw?: string;
      expect: { playerId: string; workspaceId: string } | null;
    }>;
  }>('player-token-cases.json');

  for (const testCase of fixture.cases) {
    it(testCase.name, () => {
      const token =
        testCase.raw !== undefined
          ? testCase.raw
          : `${encodeBase64Url(JSON.stringify({ alg: 'ES256', typ: 'JWT' }))}.${encodeBase64Url(
              JSON.stringify(testCase.payload)
            )}.sig`;
      const claims = readPlayerTokenClaims(token);
      expect(claims).toEqual(testCase.expect);
    });
  }
});

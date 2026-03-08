import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import { type CxOptions, cx } from "class-variance-authority";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: CxOptions) {
  return twMerge(cx(inputs));
}

export function isMacPlatform(platform: string): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

export function isWindowsPlatform(platform: string): boolean {
  return /^win(dows)?/i.test(platform);
}

function randomUuidChunk(): string {
  return Math.floor(Math.random() * 0x1_0000)
    .toString(16)
    .padStart(4, "0");
}

export function randomUuid(): string {
  const nativeRandomUuid = globalThis.crypto?.randomUUID;
  if (typeof nativeRandomUuid === "function") {
    return nativeRandomUuid.call(globalThis.crypto);
  }

  return [
    `${Date.now().toString(16)}${randomUuidChunk()}`,
    randomUuidChunk(),
    `4${randomUuidChunk().slice(1)}`,
    `${((Math.random() * 4) | 8).toString(16)}${randomUuidChunk().slice(1)}`,
    `${randomUuidChunk()}${randomUuidChunk()}${randomUuidChunk()}`,
  ].join("-");
}

export const newCommandId = (): CommandId => CommandId.makeUnsafe(randomUuid());

export const newProjectId = (): ProjectId => ProjectId.makeUnsafe(randomUuid());

export const newThreadId = (): ThreadId => ThreadId.makeUnsafe(randomUuid());

export const newMessageId = (): MessageId => MessageId.makeUnsafe(randomUuid());

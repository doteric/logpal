import { httpRequestFormat } from '../httpRequest-v1.js';
import { actionFormat } from '../action-v1.js';
import type { HttpRequestLogData } from '../httpRequest-v1.js';
import type { ActionLogData } from '../action-v1.js';
import type { z, ZodObject, ZodType } from 'zod';

export type FormatName = 'action-v1' | 'httpRequest-v1';
export type FormatOption = FormatName | ZodObject;

export type LogDataFor<Format extends FormatOption> = Format extends FormatName
  ? Format extends 'action-v1'
    ? ActionLogData
    : HttpRequestLogData
  : Format extends ZodObject
    ? Partial<z.input<Format>>
    : never;

export const resolveFormat = (format: FormatOption): ZodType => {
  if (format === 'action-v1') return actionFormat;
  if (format === 'httpRequest-v1') return httpRequestFormat;
  return format;
};

type DeepPartial<Value> = Value extends readonly (infer Item)[]
  ? DeepPartial<Item>[]
  : Value extends object
    ? { [Key in keyof Value]?: DeepPartial<Value[Key]> }
    : Value;

export type FormatLogData<Format extends z.ZodType> = DeepPartial<
  z.input<Format>
>;

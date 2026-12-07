"use client";

import { type RefObject, useEffect, useRef, useState } from "react";
import { type ApiResult, describeError, fieldErrorsOf } from "./api-client";

export interface FormErrors {
  form?: string;
  fields: Record<string, string>;
}

const NO_ERRORS: FormErrors = { fields: {} };

/**
 * Submission state for a form that calls the API: pending flag, the form's
 * error and per-field errors. After a failed submit, focus moves to the first
 * invalid field, or to the error summary, so keyboard and screen-reader users
 * land on the problem.
 */
export function useApiForm(): {
  /** False until hydrated: submitting earlier would post the form natively. */
  ready: boolean;
  pending: boolean;
  errors: FormErrors;
  formRef: RefObject<HTMLFormElement | null>;
  run: <T>(
    request: () => Promise<ApiResult<T>>,
    mapFields?: (fields: Record<string, string>, code: string) => FormErrors | null,
  ) => Promise<T | null>;
  setErrors: (errors: FormErrors) => void;
} {
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState(false);
  const [errors, setErrors] = useState<FormErrors>(NO_ERRORS);
  const [attempt, setAttempt] = useState(0);
  const formRef = useRef<HTMLFormElement | null>(null);

  useEffect(() => setReady(true), []);

  useEffect(() => {
    if (attempt === 0) return;
    const form = formRef.current;
    if (form === null) return;
    const target =
      form.querySelector<HTMLElement>('[aria-invalid="true"]') ??
      form.querySelector<HTMLElement>("[data-form-error]");
    target?.focus();
  }, [attempt]);

  async function run<T>(
    request: () => Promise<ApiResult<T>>,
    mapFields?: (fields: Record<string, string>, code: string) => FormErrors | null,
  ): Promise<T | null> {
    setPending(true);
    setErrors(NO_ERRORS);
    const result = await request();
    setPending(false);
    if (result.ok) return result.data;
    const fields = fieldErrorsOf(result.error);
    const mapped = mapFields?.(fields, result.error.code) ?? null;
    setErrors(
      mapped ??
        (Object.keys(fields).length > 0
          ? { fields }
          : { form: describeError(result.error), fields: {} }),
    );
    setAttempt((n) => n + 1);
    return null;
  }

  return {
    ready,
    pending,
    errors,
    formRef,
    run,
    setErrors: (next) => {
      setErrors(next);
      setAttempt((n) => n + 1);
    },
  };
}

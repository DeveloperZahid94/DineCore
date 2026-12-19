// Plain constants, no zod: the web apps' auth store needs them at start-up.

/** Why a sign-in ended, as error codes on 401 responses. */
export const SESSION_END_CODES = ['session_replaced', 'session_idle', 'session_ended'] as const;
export type SessionEndCode = (typeof SESSION_END_CODES)[number];

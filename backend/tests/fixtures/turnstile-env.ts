export const disabledTurnstileEnv = {
  TURNSTILE_HOME_ENABLED: "false",
  TURNSTILE_REDIRECT_ENABLED: "false",
  TURNSTILE_SYSADMIN_ENABLED: "false",
};

Object.assign(process.env, disabledTurnstileEnv);

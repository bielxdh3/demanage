const FAKE_PLUGGY_KEY_PATTERN = /^fake_[A-Za-z0-9_-]{8,123}$/;

export function isFakePluggyKey(value: string) {
  return FAKE_PLUGGY_KEY_PATTERN.test(value);
}

export function clearSubmittedCredentialValue(currentValue: string, submittedValue: string) {
  return currentValue === submittedValue ? '' : currentValue;
}

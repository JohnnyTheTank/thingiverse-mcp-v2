/** An error whose message is safe and useful to show to the model as a tool error. */
export class UserFacingError extends Error {
  override name = 'UserFacingError';
}

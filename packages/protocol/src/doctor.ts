export interface DoctorCheck {
  readonly detail: string;
  /** The only problem is an instruction file behind a symbolic link, which only the user changes. */
  readonly linkedInstructions?: boolean;
  readonly name: string;
  /** The agent program did not answer in time, so the state is not known. */
  readonly notChecked?: boolean;
  readonly status: 'fail' | 'ok' | 'warn';
}

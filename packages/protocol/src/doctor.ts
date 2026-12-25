export interface DoctorCheck {
  readonly detail: string;
  /** The only problem is an instruction file behind a symbolic link, which only the user changes. */
  readonly linkedInstructions?: boolean;
  readonly name: string;
  readonly status: 'fail' | 'ok' | 'warn';
}

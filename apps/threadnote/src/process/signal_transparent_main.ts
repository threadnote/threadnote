import {Runtime} from 'effect';

/** Native workers keep OS signal handling; their scoped parent owns cancellation. */
export const signalTransparentTeardown: Parameters<typeof Runtime.makeRunMain>[0] = ({fiber, teardown}) => {
  fiber.addObserver(exit => {
    teardown(exit, code => {
      if (code !== 0) process.exit(code);
    });
  });
};

/**
 * Ends the process with the main program. A file system call on a volume that does not answer never returns, and the
 * process waits for it, also after a time limit. The program must have written its output.
 */
export const endingTeardown: Runtime.Teardown = (exit, onExit) =>
  Runtime.defaultTeardown(exit, code => {
    onExit(code);
    // An exit without a code keeps the one that the command set.
    process.exit(code === 0 ? undefined : code);
  });

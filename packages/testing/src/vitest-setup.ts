import {removeGitRepositoryEnvironment} from './git-environment.js';

// Keep test git commands out of a repository that an inherited GIT_DIR names; see git-environment.ts. Each worker runs
// this before test code, so the git children of tests inherit none of these variables.
removeGitRepositoryEnvironment();

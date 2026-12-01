// Dependabot titles ("chore(deps): Bump ...") start with a capital, which subject-case rejects.
export default {
  extends: ['@commitlint/config-conventional'],
  ignores: [(message) => /^chore\(deps\): Bump /.test(message)],
};

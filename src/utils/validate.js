const { badRequest } = require('./errors');

/** Parse `data` with a zod schema or throw a 400 with field errors. */
function validate(schema, data) {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    const fields = {};
    for (const issue of r.error.issues) fields[issue.path.join('.') || '_'] = issue.message;
    throw badRequest('Validation failed', fields);
  }
  return r.data;
}

module.exports = { validate };

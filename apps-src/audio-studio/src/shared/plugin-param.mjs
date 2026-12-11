// Shared spelling for project, CLI, and server insert automation targets.
export const INSERT_AUTO_PARAM = /^lane\.ins([1-9]|1[0-6])\.([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})$/;
export const isInsertAutoParam = (value) => INSERT_AUTO_PARAM.test(value);

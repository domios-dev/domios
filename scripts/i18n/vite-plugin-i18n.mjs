import {
  I18N_VIRTUAL_SPECIFIER,
  isTranslatableFile,
  resolveI18nModulePath,
  transformSource,
} from "./transform.mjs";

export function domiosI18nPlugin() {
  let i18nEntryPath = resolveI18nModulePath(process.cwd());

  return {
    name: "domios-i18n-jsx-transform",
    enforce: "pre",
    configResolved(config) {
      i18nEntryPath = resolveI18nModulePath(config.root);
    },
    resolveId(source) {
      if (source === I18N_VIRTUAL_SPECIFIER) {
        return i18nEntryPath;
      }
      return null;
    },
    transform(code, id) {
      const cleanId = id.split("?")[0];
      if (!isTranslatableFile(cleanId)) return null;
      const result = transformSource(code, cleanId, {
        importSpecifier: I18N_VIRTUAL_SPECIFIER,
      });
      if (!result.changed) return null;
      return { code: result.code, map: null };
    },
  };
}

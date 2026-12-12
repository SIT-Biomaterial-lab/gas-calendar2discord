import js from "@eslint/js";
import globals from "globals";

// Google Apps Scriptが提供するグローバルオブジェクト
const gasGlobals = {
  CalendarApp: "readonly",
  Logger: "readonly",
  PropertiesService: "readonly",
  ScriptApp: "readonly",
  UrlFetchApp: "readonly",
  Utilities: "readonly",
};

export default [
  { ignores: ["node_modules/"] },
  js.configs.recommended,
  {
    files: ["main.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "script",
      globals: gasGlobals,
    },
    rules: {
      // トップレベルの関数はGASのエディタやトリガーから呼ばれる
      "no-unused-vars": ["error", { vars: "local", caughtErrors: "none" }],
    },
  },
  {
    files: ["test/**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "commonjs",
      globals: globals.node,
    },
  },
];

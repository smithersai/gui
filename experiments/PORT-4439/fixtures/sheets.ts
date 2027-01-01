/** The sheets under test, all built from strings the package already exports. */
import * as css from "@smthrs/ui-css";
import { workflowUiThemeCss } from "@smthrs/ui-styleguide";
import { compileSheet, exactCssFor } from "../src/exact.ts";

/** What `<SmithersUiStyles withTheme />` renders. */
export const fullSheet = `${workflowUiThemeCss}\n${css.uiCss}`;

/** The current stack at its best for a generated view: the fragments of the components a view may import, listed by hand. */
export const presentationSheet = [
  workflowUiThemeCss, css.sharedCss, css.buttonCss, css.badgeCss, css.cardCss, css.formCss, css.alertCss, css.tableCss,
  css.progressCss, css.loadingCss, css.separatorCss, css.emptyStateCss, css.sectionHeaderCss, css.kpiStatCss, css.reducedMotionCss,
].map((block) => block.trim()).join("\n");

/** The same for the server-rendered run report, which adds a breadcrumb trail. */
export const reportSheet = `${presentationSheet}\n${css.breadcrumbsCss.trim()}`;

export const compiled = compileSheet(fullSheet);

/** Only the rules this markup can match. */
export const exactSheet = (markup: string): string => exactCssFor(compiled, markup);

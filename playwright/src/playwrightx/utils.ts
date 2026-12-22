import * as process from "process";
import * as child_process from "child_process";
import * as util from "util";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash } from 'crypto';
import AdmZip from "adm-zip";
import { TestCase } from "testsolar-oss-sdk/src/testsolar_sdk/model/test";
import log from 'testsolar-oss-sdk/src/testsolar_sdk/logger';
import {
  TestResult,
  TestCaseStep,
  TestCaseLog,
  LogLevel,
  ResultType,
  AttachmentType,
  Attachment,
} from "testsolar-oss-sdk/src/testsolar_sdk/model/testresult";

import Reporter from "testsolar-oss-sdk/src/testsolar_sdk/reporter";
import {
  LoadError,
} from "testsolar-oss-sdk/src/testsolar_sdk/model/load";

const exec = util.promisify(child_process.exec);

interface ResultError {
  message: string;
}

interface OutInfo {
  text: string
}

interface AttachmentInfo {
  name: string;
  path: string;
  contentType: string;
}

interface Result {
  startTime: string;
  duration: number;
  status: string;
  error?: ResultError;
  errors?: ResultError[];
  stdout?: OutInfo[];
  stderr?: OutInfo[];
  attachments?: AttachmentInfo[];
}

// 兼容两种 annotation 格式：
// 旧版 Playwright 不校验 schema，原始对象 { owner, description } 会被原样透传进报告；
// 新版 Playwright（1.4x+）严格校验，规范格式为 { type: string, description?: string }
interface Annotations {
  type?: string;
  owner?: string;
  description?: string;
}

interface Test {
  annotations: Annotations[] | null;
  projectId: string;
  results: Result[];
}

interface Spec {
  title: string;
  file: string;
  tests?: Test[];
}

interface Suite {
  title: string;
  file: string;
  suites?: Suite[];
  specs: Spec[];
}

interface Data {
  config: {
    rootDir: string;
  };
  suites: Suite[];
}

interface Location {
  file: string;
  line: number;
  column: number;
}

interface Error {
  message: string;
  stack: string;
  location: Location;
  snippet: string;
}

interface Stats {
  startTime: string;
  duration: number;
}

interface JsonData {
  config?: {
    rootDir: string;
  };
  stats: Stats;
  suites: Suite[];
  errors: Error[];
}

interface SpecResult {
  projectID: string | null;
  result: string;
  duration: number;
  startTime: number;
  endTime: number;
  message: string;
  content: string;
  owner: string | null;
  description: string | null;
  attachments?: Attachment[];
}

// 定义JSON数据的类型接口
interface PlaywrightReport {
  errors: Array<{
    message: string;
    stack: string;
    location?: {
      file: string;
      column: number;
      line: number;
    };
    snippet: string;
  }>;
  stats: {
    startTime: string;
    duration: number;
    expected: number;
    skipped: number;
    unexpected: number;
    flaky: number;
  };
}

// 转义字符串中的正则表达式特殊字符，使其能作为字面字符串在正则中安全匹配。
// 用于 --grep 参数：Playwright 会将该值当作正则表达式（forceRegExp），
// 若用例标题本身包含 ()[]{}.*+?^$|\ 等字符（如常见的 "(60087660)" 用例ID后缀），
// 未转义会导致正则语义错位，无法匹配到真实用例标题。
export function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 转义字符串，使其能安全嵌入到 shell 双引号 "..." 语境中而不被提前截断/破坏结构。
// 命令最终是通过 child_process.exec（内部走系统 shell，如 sh -c "..."）执行的，
// 若 --grep="${pattern}" 中的 pattern 本身包含双引号 "、反斜杠 \、美元符 $ 或反引号 `，
// 这些字符在 POSIX shell 双引号语境下有特殊含义（提前结束引用、变量替换、命令替换等），
// 会导致 shell 把命令切分成错误的参数（例如用例标题中常见的 点击"了解详情" 这种带英文引号的步骤描述），
// 使 Playwright 收到被截断/错乱的 --grep 值，从而匹配不到任何用例，抛出 "No tests found." 错误。
// 因此在拼接进双引号字符串前，需要对这四个字符做反斜杠转义。
export function escapeShellDoubleQuoted(str: string): string {
  return str.replace(/[\\$`"]/g, "\\$&");
}

export function encodeQueryParams(url: string): string {
  // 查找问号位置
  const questionMarkIndex = url.indexOf('?');
  
  // 如果没有问号，直接返回原字符串
  if (questionMarkIndex === -1) {
    return url;
  }
  
  // 分割URL为基础部分和查询参数部分
  const baseUrl = url.substring(0, questionMarkIndex);
  const queryString = url.substring(questionMarkIndex + 1);
  
  // 对查询参数部分进行编码
  const encodedQueryString = encodeURIComponent(queryString);
  
  // 重新拼接返回结果
  return `${baseUrl}?${encodedQueryString}`;
}

// 执行命令并返回结果
export async function executeCommand(
  command: string,
  options?: child_process.ExecOptions,
): Promise<{ stdout: string; stderr: string; error?: Error }> {
  try {
    const { stdout, stderr } = await exec(command, {
      ...options,
      encoding: "utf-8",
    });
    return { stdout: String(stdout), stderr: String(stderr) };
  } catch (error) {
    const typedError = error as Error & { stdout: string; stderr: string }; // 类型断言
    // log.error(
    //   `Error executing command: ${command}\nError stdout: ${typedError.stdout}\nError stderr: ${typedError.stderr}, please check testcase's log`,
    // );
    return {
      stdout: typedError.stdout,
      stderr: typedError.stderr,
      error: typedError,
    };
  }
}

export function parseErrorCases(
  jsonData: JsonData,
  cases: string[],
): Record<string, SpecResult[]> {
  const caseResults: Record<string, SpecResult[]> = {};

  // 防御：jsonData 可能为 undefined/null（Playwright 在 No tests found 时不生成 JSON 文件，
  // 导致 JSON.parse 拿到 undefined，进而传入本函数后访问 .stats 直接 crash）
  if (!jsonData) {
    log.error("parseErrorCases 收到空的 jsonData，用例可能未匹配到任何测试");
    const message = "No tests found / 未找到匹配的测试用例，请检查用例名称是否正确";
    for (const testCase of cases) {
      caseResults[testCase] = [
        {
          projectID: null,
          result: "failed",
          duration: 0,
          startTime: Date.now() / 1000,
          endTime: Date.now() / 1000,
          message: message,
          content: message,
          owner: null,
          description: null,
        },
      ];
    }
    return caseResults;
  }

  // 获取统计信息
  const startTime = jsonData.stats?.startTime || new Date().toISOString();
  const duration = jsonData.stats?.duration || 0;
  const [specStartTime, specEndTime, specDuration] = parseTimeStamp(
    startTime,
    duration,
  );

  // 检查 suites 是否为空
  if (!jsonData.suites || jsonData.suites.length === 0) {
    if (jsonData.errors && jsonData.errors.length > 0) {
      // 处理存在的错误
      for (const error of jsonData.errors) {
        const errorMessage = error.message || "";
        const errorStack = error.stack || "";
        const errorLocation = error.location
          ? `${error.location.file}:${error.location.line}:${error.location.column}`
          : "未知位置";
        const errorSnippet = error.snippet || "";

        // 构建错误信息的结构
        const errorResult = {
          projectID: null, // 根据实际情况设置或从 error 对象中获取
          result: "failed",
          duration: specDuration, // 从统计信息中获取耗时
          startTime: specStartTime, // 从统计信息中获取启动时间
          endTime: specEndTime, // 计算结束时间
          message: errorMessage,
          content: `${errorStack}\nLocation: ${errorLocation}\nSnippet:\n${errorSnippet}`,
          owner: null, // 根据实际情况设置或从 error 对象中获取
          description: null, // 根据实际情况设置或从 error 对象中获取
        };

        // 遍历 cases，为每个 case 添加错误信息
        for (const testCase of cases) {
          caseResults[testCase] = [errorResult];
        }
      }
    } else {
      // 当 suites 和 errors 都为空时，添加特殊消息
      const message = "日志为空，请检查用例本地是否跑通，或者联系腾讯云助手";
      for (const testCase of cases) {
        caseResults[testCase] = [
          {
            projectID: null,
            result: "failed",
            duration: specDuration,
            startTime: specStartTime,
            endTime: specEndTime,
            message: message,
            content: message,
            owner: null,
            description: null,
          },
        ];
      }
    }
  }

  return caseResults;
}

// 判断路径是文件还是目录
export const isFileOrDirectory = (filePath: string) => {
  try {
    const stats = fs.statSync(filePath);
    if (stats.isFile()) {
      return 1; // 文件
    } else if (stats.isDirectory()) {
      return -1; // 目录
    } else {
      return 0; // 其他类型
    }
  } catch (err) {
    return 0; // 其他类型
  }
};

// 根据选择器过滤测试用例
export const filterTestcases = async (
  testSelectors: string[],
  parsedTestcases: string[],
  exclude: boolean = false,
): Promise<string[]> => {
  if (testSelectors.length === 0) {
    return parsedTestcases;
  }
  const filteredTestcases: string[] = [];

  for (const testCase of parsedTestcases) {
    let matched = false;

    for (const selector of testSelectors) {
      const fileType = isFileOrDirectory(selector);
      if (fileType === -1) {
        // 如果selector是目录路径，检查testCase是否包含selector + '/' 避免文件名与用例名重复
        if (testCase.includes(selector + "/")) {
          matched = true;
          break;
        }
      } else {
        if (testCase.includes(encodeQueryParams(selector))) {
          matched = true;
          break;
        }
      }
    }

    // 根据 exclude 参数，确定是否将匹配的测试用例包含在结果中
    if (exclude && !matched) {
      filteredTestcases.push(testCase);
    } else if (!exclude && matched) {
      filteredTestcases.push(testCase);
    }
  }

  return filteredTestcases;
};

// 解析测试用例
export const parseTestcase = (
  projPath: string,
  data: Data,
  rootDir: string | null = null,
  specFile: string | null = null,
): string[] => {
  let testcases: string[] = [];
  const rootPath = rootDir ? rootDir : data.config.rootDir;

  data.suites.forEach((suite: Suite) => {
    // 顶层 suite 的 file 才是真实的用例文件；嵌套 suite 的 file 是 describe 的调用位置，
    // 当 describe 写在被 spec 导入的辅助文件中（如 cases/xx/index.ts）时它并不是用例文件，
    // 因此嵌套 suite 统一沿用顶层用例文件
    const file = specFile ?? suite.file;
    const casePath = (rootPath + "/" + file).replace(`${projPath}/`, "");
    if (suite.suites) {
      const cases = parseTestcase(
        projPath,
        { config: data.config, suites: suite.suites },
        rootPath,
        file,
      );
      testcases = testcases.concat(cases);
    } else {
      const desc = suite.title === suite.file ? "" : suite.title;

      suite.specs.forEach((spec: Spec) => {
        const caseName = spec.title;
        const testcase =
          casePath + "?" + (desc ? `${desc} ${caseName}` : caseName);
        testcases.push(encodeQueryParams(testcase));
      });
    }
  });

  return Array.from(new Set(testcases));
};

/// 生成运行测试用例的命令

// 每个 run.js 进程使用独立 wrapper，避免并发进程覆盖或删除彼此的配置。
function getScreenshotWrapperConfigName(): string {
  return `.testsolar.screenshot.${process.pid}.config.ts`;
}

function getScreenshotWrapperConfigPath(projPath: string): string {
  return path.join(projPath, getScreenshotWrapperConfigName());
}

// 读取截图模式配置（取值与 Playwright use.screenshot 一致：on / only-on-failure / off）
export function getScreenshotMode(): string {
  const screenshotEnv = process.env.TESTSOLAR_TTP_SCREENSHOT || "";
  if (screenshotEnv === "0") {
    return "off";
  }
  if (screenshotEnv === "only-on-failure") {
    return "only-on-failure";
  }
  return "on";
}

// 生成截图 wrapper config，返回其相对路径（用作 --config 参数值）；截图关闭时返回 null。
// 背景：Playwright CLI 不支持 --screenshot 选项（任何版本都没有，传入会直接报
// unknown option 使整条命令失败），截图只能通过 config 的 use.screenshot 配置。
// 因此采用 wrapper config 注入：
// - 存在用户 playwright config：import 继承并覆盖 use.screenshot，
//   其余配置（testDir/projects/reporter 等）全部保留；
// - 不存在：生成仅含截图配置的最小 config（testDir 等走 Playwright 默认值）。
export function generateScreenshotWrapperConfig(
  projPath: string,
  screenshotMode: string,
): string | null {
  if (screenshotMode === "off") {
    return null;
  }

  const wrapperPath = getScreenshotWrapperConfigPath(projPath);
  const candidates = [
    "playwright.config.ts",
    "playwright.config.js",
    "playwright.config.mjs",
    "playwright.config.cjs",
    "playwright.config.mts",
    "playwright.config.cts",
  ];
  const userConfig = candidates.find((f) =>
    fs.existsSync(path.join(projPath, f)),
  );

  let content: string;
  if (userConfig) {
    // Playwright 的 esbuild loader 可解析无扩展名的 .ts/.js 相对导入；
    // .mjs/.cjs/.mts/.cts 需显式携带扩展名
    const ext = path.extname(userConfig);
    const importPath = [".ts", ".js"].includes(ext)
      ? `./${userConfig.slice(0, -ext.length)}`
      : `./${userConfig}`;
    content = `// Auto-generated by TestSolar playwright testtool. Do NOT commit.
import base from '${importPath}';

export default {
  ...base,
  use: { ...base?.use, screenshot: '${screenshotMode}' },
};
`;
  } else {
    content = `// Auto-generated by TestSolar playwright testtool. Do NOT commit.
export default {
  use: { screenshot: '${screenshotMode}' },
};
`;
  }

  try {
    fs.writeFileSync(wrapperPath, content, "utf-8");
    log.info(`Generated screenshot wrapper config: ${wrapperPath}`);
    return getScreenshotWrapperConfigName();
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Unknown error";
    log.error(`Failed to generate screenshot wrapper config: ${msg}`);
    return null;
  }
}

// 清理生成的截图 wrapper config（任务结束时调用，避免污染用户工程目录）
export function cleanupScreenshotWrapperConfig(projPath: string): void {
  const wrapperPath = getScreenshotWrapperConfigPath(projPath);
  try {
    if (fs.existsSync(wrapperPath)) {
      fs.rmSync(wrapperPath);
      log.info(`Removed screenshot wrapper config: ${wrapperPath}`);
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Unknown error";
    log.error(`Failed to remove screenshot wrapper config: ${msg}`);
  }
}

// 收集 Playwright HTML 报告到 attachments 目录（平台收集后可在报告附件中查看）。
// 关键约束：容器 SDK 只上传 attachments 目录下的**顶层文件**，不递归子目录，
// 因此 HTML 报告必须以单文件形式放入顶层：
// - Playwright >= 1.42 的 HTML 报告是自包含单文件（目录内仅 index.html），
//   直接拷贝为 html-report-<pid>-<时间戳>.html，下载后可直接打开；
// - 旧版本为多文件（index.html + data/assets），打 zip 兜底；
// - html reporter 每次运行会重建 playwright-report 目录，因此每条命令执行后立即收集，
//   文件名用 pid+时间戳避免按文件分组多次执行时互相覆盖。
export function collectHtmlReport(
  projPath: string,
  attachmentsPath: string,
  htmlReportDir = path.join(projPath, "playwright-report"),
): void {
  const htmlReportEnabled = process.env.TESTSOLAR_TTP_HTMLREPORT !== "0";
  if (!htmlReportEnabled || !fs.existsSync(htmlReportDir)) {
    return;
  }

  const stamp = `${process.pid}-${Date.now()}`;
  try {
    const entries = fs.readdirSync(htmlReportDir);
    const onlyIndexHtml =
      entries.length === 1 && entries[0] === "index.html";

    if (onlyIndexHtml) {
      const targetFile = path.join(attachmentsPath, `html-report-${stamp}.html`);
      fs.copyFileSync(path.join(htmlReportDir, "index.html"), targetFile);
      log.info(`HTML report copied to: ${targetFile}`);
    } else {
      const zip = new AdmZip();
      zip.addLocalFolder(htmlReportDir);
      const zipPath = path.join(attachmentsPath, `html-report-${stamp}.zip`);
      zip.writeZip(zipPath);
      log.info(`HTML report zipped to: ${zipPath}`);
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Unknown error";
    log.error(`Failed to collect HTML report: ${msg}`);
  }
}

export function generateCommands(
  casePath: string,
  testCases: string[],
  jsonName: string,
  projPath = "",
): { command: string; testIdentifiers: string[] } {
  const testIdentifiers: string[] = [];

  // 从环境变量中获取 TESTSOLAR_TTP_EXTRAARGS 值
  const extraArgs = process.env.TESTSOLAR_TTP_EXTRAARGS || "";
  
  // 默认启用环境变量JSON文件，除非明确设置为"0"才禁用
  const useEnvJsonFile = process.env.TESTSOLAR_TTP_ENVJSONFILE !== "0";
  const runAllCases = process.env.TESTSOLAR_TTP_RUNALLCASES?.toLowerCase() === "1" || 
                    process.env.TESTSOLAR_TTP_RUNALLCASES?.toLowerCase() === "true";

  // 默认启用trace，只有当明确设置TESTSOLAR_TTP_TRACE为"0"时才关闭
  const disableTrace = process.env.TESTSOLAR_TTP_TRACE === "0";
  const traceOption = disableTrace ? "--trace off" : "--trace on";

  // 默认生成HTML报告（--reporter=json,html），执行后由 executeCommands 收集
  // playwright-report 目录放入 attachments，平台收集后可在报告附件中查看；
  // 只有当明确设置TESTSOLAR_TTP_HTMLREPORT为"0"时才关闭
  const disableHtmlReport = process.env.TESTSOLAR_TTP_HTMLREPORT === "0";
  const reporterOption = disableHtmlReport
    ? "--reporter=json"
    : "--reporter=json,html";

  // 截图模式（TESTSOLAR_TTP_SCREENSHOT）：
  //   "0"                - 关闭截图
  //   "only-on-failure"  - 仅失败用例截图
  //   其他值/未设置      - 所有用例截图（默认）
  // 注意：Playwright CLI 不支持 --screenshot 选项（传入会报 unknown option 导致整条
  // 命令直接失败），因此通过 --config 指向自动生成的 wrapper config 注入 use.screenshot，
  // wrapper 会继承用户 config，无需用户修改工程配置。
  // executeCommands 会在执行命令前调用 generateScreenshotWrapperConfig 生成该文件。
  const screenshotMode = getScreenshotMode();
  const screenshotConfig = projPath
    ? `"${escapeShellDoubleQuoted(getScreenshotWrapperConfigPath(projPath))}"`
    : getScreenshotWrapperConfigName();
  const screenshotOption =
    screenshotMode === "off"
      ? ""
      : `--config=${screenshotConfig}`;
  
  // 读取工作进程数量配置
  const workCounts = process.env.TESTSOLAR_TTP_WORKCOUNTS;
  // 如果指定了工作进程数量，则添加 --workers 参数
  const workersOption = workCounts ? `--workers=${workCounts}` : "";

  // 创建基于测试路径和测试用例的哈希值
  const input = `${casePath}-${testCases.join('-')}-${Date.now()}-${Math.random()}`;
  const hash = createHash('md5').update(input).digest('hex').substring(0, 10);
  const outputOption = `--output=test-results-${hash}`;
  
  // 检查是否为 fileMode
  const fileMode = process.env.TESTSOLAR_TTP_FILEMODE == "1";
  
  // 获取 grep 模式（在 fileMode 下不使用 grep）
  // 注意有两层转义需要处理：
  // 1) 正则层面：Playwright 会把 --grep 的值当作正则表达式（forceRegExp 内部执行 new RegExp(pattern, "gi")）。
  //    用例标题中常见的 "(" ")" "." "*" "?" "+" "[" "]" "{" "}" "^" "$" "|" "\" 在正则中都有特殊含义，
  //    若不转义会导致用例标题（比如带 "(60087660)" 这种 ID 后缀）无法与真实标题正确匹配。
  // 2) shell 层面：command 最终通过 child_process.exec（内部走系统 shell）执行，
  //    --grep="${pattern}" 整体处于 shell 双引号语境中，若 pattern 含有英文双引号 "
  //    （比如用例标题里常见的 点击"了解详情" 这种步骤描述），会被 shell 当作引号边界提前截断/错乱整条命令。
  //    因此正则转义之后，还需要再做一次 shell 双引号语境转义，才能安全拼进 --grep="..."。
  // 两者叠加缺一，都会导致 Playwright 过滤后测试数为 0，进而抛出 "No tests found." 错误。
  let grepPattern = "";
  if (testCases.length > 0 && !fileMode && !runAllCases) {
    const escapedPattern = testCases
      .map((testCase) => escapeShellDoubleQuoted(escapeRegExp(decodeURIComponent(testCase))))
      .join("|");
    grepPattern = `--grep="${escapedPattern}"`;
  }

  let command;
  
  if (useEnvJsonFile) {
    // 使用环境变量设置 JSON 输出
    if (testCases.length === 0) {
      // 在 fileMode 下，即使没有具体测试用例，也要指定文件路径
      if (fileMode) {
        command = `export PLAYWRIGHT_JSON_OUTPUT_NAME=${jsonName} && npx playwright test ${casePath} ${reporterOption} ${traceOption} ${screenshotOption} ${workersOption} ${outputOption} ${extraArgs}`;
      } else {
        command = `export PLAYWRIGHT_JSON_OUTPUT_NAME=${jsonName} && npx playwright test ${reporterOption} ${traceOption} ${screenshotOption} ${workersOption} ${outputOption} ${extraArgs}`;
      }
    } else {
      if (runAllCases) {
        // 注意：casePath 在此处通常是具体的 spec 文件路径（如 tests/a/b.spec.ts），
        // 不能再拼接 "./" 前缀和结尾 "/"，否则会生成不存在的路径（如 "./tests/a/b.spec.ts/"），
        // 导致 Playwright 无法匹配到任何测试文件而抛出 "No tests found." 错误。
        command = `export PLAYWRIGHT_JSON_OUTPUT_NAME=${jsonName} && npx playwright test ${casePath} ${reporterOption} ${traceOption} ${screenshotOption} ${workersOption} ${outputOption} ${extraArgs}`;
      } else {
        command = `export PLAYWRIGHT_JSON_OUTPUT_NAME=${jsonName} && npx playwright test ${casePath} ${grepPattern} ${reporterOption} ${traceOption} ${screenshotOption} ${workersOption} ${outputOption} ${extraArgs}`;
      }
    }
  } else {
    // 使用原始的重定向方式
    if (testCases.length === 0) {
      // 在 fileMode 下，即使没有具体测试用例，也要指定文件路径
      if (fileMode) {
        command = `npx playwright test ${casePath} ${reporterOption} ${traceOption} ${screenshotOption} ${workersOption} ${outputOption} ${extraArgs} > ${jsonName}`;
      } else {
        command = `npx playwright test ${reporterOption} ${traceOption} ${screenshotOption} ${workersOption} ${outputOption} ${extraArgs} > ${jsonName}`;
      }
    } else {
      if (runAllCases) {
        // 同上：不能拼接 "./" 与结尾 "/"，否则匹配不到具体的 spec 文件
        command = `export PLAYWRIGHT_JSON_OUTPUT_NAME=${jsonName} && npx playwright test ${casePath} ${reporterOption} ${traceOption} ${screenshotOption} ${workersOption} ${outputOption} ${extraArgs}`;
      } else {
        command = `npx playwright test ${casePath} ${grepPattern} ${reporterOption} ${traceOption} ${screenshotOption} ${workersOption} ${outputOption} ${extraArgs} > ${jsonName}`;
      }
    }
  }

  // 生成测试标识符
  for (const testcase of testCases) {
    testIdentifiers.push(`${casePath}?${testcase}`);
  }

  log.info(`Generated command for test cases: ${command}`);
  return { command, testIdentifiers };
}

// 处理文件路径，移除项目路径前缀
export function handlePath(projPath: string, filePath: string): string {
  return filePath.replace(`${projPath}/`, "");
}

// 解析时间戳，返回 [startSec, endSec, durationSec]，单位均为秒（保留毫秒小数）。
//
// 输入：Playwright JSON reporter 写出的 startTime 字符串。Playwright 内部固定
// 调用 `Date.prototype.toISOString()` 生成它，**正常情况下都带 'Z' 后缀**
// （详见 playwright/lib/runner/index.js: `startTime: result.startTime.toISOString()`）。
//
// 解析策略：严格遵循 ECMAScript Date 规范，不再做"无后缀强制 UTC"的兜底——
// 上一版那个兜底在线上反而引入了反向偏移：若 Playwright 跑在东八区且导出的是
// 本地墙钟字符串（带或不带 Z），强制按 UTC 解析会让上报时间领先真实 UTC 8h。
//
// 各种字符串行为（在东八区机器上）：
//   "2026-06-15T10:04:49Z"          → UTC 10:04           ✅
//   "2026-06-15T18:04:49+08:00"     → UTC 10:04           ✅
//   "2026-06-15T18:04:49"           → 按本地解析 → UTC 10:04 ✅（东八区）
//   "2026-06-15T18:04:49Z"  ← 带错 Z → UTC 18:04 ❌ 比真实领先 8h
//
// 最后一种是"上游字符串本身就有 bug"，单凭这里没法自动纠正。
// 提供一个应急环境变量 TESTSOLAR_TTP_REPORT_TZ_OFFSET_MIN：
//   - 单位分钟，正负皆可（如 "-480" 表示把解析出的 UTC 时间再 -8h）
//   - 仅在确认上游字符串带错时才设置，默认不启用，对正常数据零影响
//
// 返回值统一为秒级（带毫秒小数），保持与下游 `result.startTime * 1000` 调用一致。
export function parseTimeStamp(
  startTime: string,
  duration: number,
): [number, number, number] {
  const rawMs = new Date(startTime).getTime();
  if (Number.isNaN(rawMs)) {
    log.error(`parseTimeStamp 解析失败，startTime=${startTime}，回退使用当前时间`);
    const fallback = Date.now();
    return [fallback / 1000, (fallback + duration) / 1000, duration / 1000];
  }

  // 应急偏移修正：仅当显式设置环境变量时生效，便于线下定位 / 应急止血。
  const offsetMs = readReportTzOffsetMs();
  const startMs = rawMs + offsetMs;

  if (offsetMs !== 0) {
    log.info(
      `parseTimeStamp 应用 TZ 偏移修正：startTime=${startTime} rawUtc=${new Date(rawMs).toISOString()} offsetMin=${offsetMs / 60000} -> ${new Date(startMs).toISOString()}`,
    );
  }

  const endMs = startMs + duration;
  return [startMs / 1000, endMs / 1000, duration / 1000];
}

// 读取应急偏移配置，单位毫秒。无效值视为 0（不修正）。
function readReportTzOffsetMs(): number {
  const raw = process.env.TESTSOLAR_TTP_REPORT_TZ_OFFSET_MIN;
  if (!raw) return 0;
  const min = Number(raw);
  if (!Number.isFinite(min)) {
    log.error(`TESTSOLAR_TTP_REPORT_TZ_OFFSET_MIN 不是合法数字，忽略：${raw}`);
    return 0;
  }
  return min * 60 * 1000;
}

// 解析 JSON 内容并返回用例结果
export function parseJsonContent(
  projPath: string,
  data: { config?: { rootDir?: string }; suites?: Suite[]; errors?: Error[]; stats?: Stats },
  rootDir: string | null = null,
): Record<string, SpecResult[]> {
  log.info("-------开始解析 JSON 内容...-------");
  const rootPath = data.config?.rootDir || rootDir;
  log.info(`使用根路径: ${rootPath}`);
  const caseResults: Record<string, SpecResult[]> = {};

  // 解析 suites 数组并处理用例结果
  // specFile: 顶层 suite 对应的真实用例文件，嵌套 suite 沿用它（原因同 parseTestcase）
  const parseSuites = (
    suites: Suite[],
    currentRootPath: string | null,
    specFile: string | null = null,
  ) => {
    log.info(`正在解析 suites。suites 数量: ${suites.length}`);
    for (const suite of suites) {
      const desc = suite.title === suite.file ? "" : suite.title;
      log.info(`正在处理 suite: ${suite.title}`);

      if (suite.specs) {
        log.info(`发现 specs。specs 数量: ${suite.specs.length}`);
        for (const spec of suite.specs) {
          const specTitle = spec.title;
          log.info(`正在处理 spec: ${specTitle}`);
          const specFilePath = handlePath(
            projPath,
            `${currentRootPath}/${specFile ?? spec.file}`,
          );
          const specName = `${specFilePath}?${desc ? desc + " " : ""}${specTitle}`;
          log.info(`Spec 名称: ${specName}`);
          let specResult: SpecResult | null = null;

          if (spec.tests) {
            log.info(`发现 tests。tests 数量: ${spec.tests.length}`);
            for (const test of spec.tests) {
              let owner: string | null = null;
              let description: string | null = null;

              if (test.annotations) {
                for (const annotation of test.annotations) {
                  if (annotation.type === "owner") {
                    // 新版 Playwright 规范格式 { type: "owner", description: "<负责人>" }
                    if (annotation.description) {
                      owner = annotation.description;
                    }
                  } else if (annotation.type === "description") {
                    // 新版 Playwright 规范格式 { type: "description", description: "<用例描述>" }
                    if (annotation.description) {
                      description = annotation.description;
                    }
                  } else {
                    // 旧版 Playwright 透传的原始格式 { owner, description }
                    if (annotation.owner) {
                      owner = annotation.owner;
                    }
                    if (annotation.description) {
                      description = annotation.description;
                    }
                  }
                }
              }

              const results = test.results;
              const specProjectId = test.projectId;
              log.info(`原始测试用例结果: ${JSON.stringify(results)}`);
              for (const result of results) {
                const [specStartTime, specEndTime, duration] = parseTimeStamp(
                  result.startTime,
                  result.duration,
                );
                const specErrorMsg = result.error ? result.error.message : "";
                let specErrorCtx = "";

                // 处理标准输出信息，将其添加到content中
                if (result.stdout && result.stdout.length > 0) {
                  log.info(`发现 stdout。stdout 数量: ${result.stdout.length}`);
                  specErrorCtx += "\n==== 标准输出 ====\n";
                  for (const output of result.stdout) {
                    specErrorCtx += output.text;
                  }
                }

                // 处理标准错误输出信息，也添加到content中
                if (result.stderr && result.stderr.length > 0) {
                  log.info(`发现 stderr。stderr 数量: ${result.stderr.length}`);
                  specErrorCtx += "\n==== 标准错误输出 ====\n";
                  for (const errOutput of result.stderr) {
                    specErrorCtx += errOutput.text;
                  }
                }

                // 处理错误信息：仅在明确失败状态（failed/timedOut/interrupted）下追加"错误信息"标题，
                // 避免 skipped 等非失败状态被误标记为错误。
                if (result.errors) {
                  log.info(
                    `发现 errors。errors 数量: ${result.errors.length}`,
                  );
                  const failedStatuses = ["failed", "timedout", "interrupted"];
                  const isFailedStatus = failedStatuses.includes(
                    (result.status || "").toLowerCase(),
                  );
                  if (isFailedStatus) {
                    specErrorCtx += "\n==== 错误信息 ====\n";
                  }
                  for (const error of result.errors) {
                    specErrorCtx += error.message + "\n";
                  }
                }


                // 处理附件
                const testcaseAttachments: Attachment[] = [];
                if (result.attachments && result.attachments.length > 0) {
                  // 直接使用系统临时目录
                  const targetDir = os.tmpdir();
                
                  for (const attachment of result.attachments) {
                    const attachmentName = attachment.name;
                    const attachmentPath = attachment.path;
                    const contentType = attachment.contentType || "";
                    
                    if ((["screenshot", "video", "trace"].includes(attachmentName) || contentType.startsWith("image/")) && attachmentPath) {
                      try {
                        // 获取原始文件名和扩展名
                        const originalName = path.basename(attachmentPath);
                        const ext = path.extname(originalName);
                        const nameWithoutExt = path.basename(originalName, ext);
                        
                        // 添加时间戳创建新文件名，确保唯一性
                        const timestamp = new Date().getTime();
                        const fileName = `${nameWithoutExt}_${timestamp}${ext}`;
                        
                        // 构建新的文件路径
                        const newPath = path.join(targetDir, fileName);
                        
                        // 检查源文件是否存在
                        if (fs.existsSync(attachmentPath)) {
                          // 复制文件到临时目录
                          fs.copyFileSync(attachmentPath, newPath);
                          testcaseAttachments.push(
                            new Attachment(fileName, newPath, AttachmentType.FILE)
                          );
                        } else {
                          // 源文件不存在，使用原路径
                          testcaseAttachments.push(
                            new Attachment(originalName, attachmentPath, AttachmentType.FILE)
                          );
                        }
                      } catch (error) {
                        const message = error instanceof Error ? error.message : "Unknown error";
                        log.error(`复制文件 ${attachmentPath} 失败: ${message}`);
                      }
                    }
                  }
                }
                
                specResult = {
                  projectID: specProjectId,
                  result: result.status,
                  duration: duration,
                  startTime: specStartTime,
                  endTime: specEndTime,
                  message: specErrorMsg,
                  content: specErrorCtx, // 现在包含错误、stdout和stderr
                  owner: owner,
                  description: description,
                  attachments: testcaseAttachments,
                };
              }
            }

            if (!caseResults[specName]) {
              log.info(`为 ${specName} 添加新的 spec 结果`);
              caseResults[specName] = specResult ? [specResult] : [];
            } else {
              if (specResult) {
                log.info(`为 ${specName} 追加 spec 结果`);
                caseResults[specName].push(specResult);
              }
            }
          }
        }

        if (suite.suites) {
          log.info(`正在处理 suite 的嵌套 suites: ${suite.title}`);
          parseSuites(suite.suites, currentRootPath, specFile ?? suite.file);
        }
      }
    };
  }
  parseSuites(data.suites || [], rootPath);

  log.info("完成 JSON 内容解析。");
  return caseResults;
}

// 解析 JSON 文件并返回用例结果
export function parseJsonFile(
  projPath: string,
  jsonFile: string,
  cases: string[],
): Record<string, SpecResult[]> {
  log.info(
    `function parseJsonFile: ${process.env.PLAYWRIGHT_JSON_OUTPUT_NAME}`,
  );

  // 防御：Playwright 在 "No tests found" 等场景下不会生成 JSON 结果文件
  if (!fs.existsSync(jsonFile)) {
    log.error(`JSON 结果文件不存在: ${jsonFile}，将作为未匹配到用例处理`);
    return parseErrorCases(null as unknown as JsonData, cases);
  }

  let data: JsonData | null = null;
  try {
    data = JSON.parse(fs.readFileSync(jsonFile, "utf-8"));
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown error";
    log.error(`JSON 文件解析失败: ${jsonFile}, 错误: ${msg}`);
    return parseErrorCases(null as unknown as JsonData, cases);
  }

  if (!data) {
    return parseErrorCases(null as unknown as JsonData, cases);
  }

  const result = parseJsonContent(projPath, data);

  log.info(`Parse result from json: ${JSON.stringify(result, null, 2)}`);
  if (result && Object.keys(result).length > 0) {
    return result;
  } else {
    // 如果 result 为空，则调用 parseErrorCases 方法
    const testErrorResults = parseErrorCases(data, cases);
    log.info(`Parse result from error info: ${JSON.stringify(testErrorResults)}`);
    return testErrorResults;
  }
}

export function createTempDirectory(): string {
  const prefix = "caseOutPut";
  const tempDirectory = path.join(os.homedir(), `${prefix}-${Date.now()}`);

  try {
    fs.mkdirSync(tempDirectory);
    log.info(`Temporary directory created: ${tempDirectory}`);
    return tempDirectory;
  } catch (error) {
    // 这里我们假设捕获的错误是 Error 类型的实例
    const message = error instanceof Error ? error.message : "Unknown error";
    log.error(`Failed to create temporary directory: ${message}`);
    throw error;
  }
}

// 执行命令列表并上报结果
export async function executeCommands(
  projPath: string,
  command: string,
  cases: string[],
  jsonFile: string,  // 接收jsonFile作为参数
  attachmentsPath: string,
): Promise<Record<string, SpecResult[]>> {
  // 生成截图 wrapper config（generateCommands 生成的命令通过 --config 引用它）
  generateScreenshotWrapperConfig(projPath, getScreenshotMode());

  const results: Record<string, SpecResult[]> = {};
  const htmlReportDir = path.join(projPath, `playwright-report-${process.pid}`);
  // 同一 run.js 进程会执行多个文件，避免启动失败时误收上一次报告。
  fs.rmSync(htmlReportDir, { recursive: true, force: true });

  try {
    const { stdout, stderr } = await executeCommand(command, {
      cwd: projPath,
      env: {
        ...process.env,
        // 禁止失败用例自动启动 HTML 报告服务；旧变量兼容老版本 Playwright。
        PLAYWRIGHT_HTML_OPEN: "never",
        PW_TEST_HTML_REPORT_OPEN: "never",
        // 固定输出到 projPath，避免受上层 package.json 定位影响，并按进程隔离。
        PLAYWRIGHT_HTML_OUTPUT_DIR: htmlReportDir,
        PLAYWRIGHT_HTML_REPORT: htmlReportDir,
      },
    });
    log.info(
      `Run cmdline: ${command} \n Run stdout: ${stdout}\nRun stderr: ${stderr}`,
    );

    // 检查 JSON 文件是否存在
    if (!fs.existsSync(jsonFile)) {
      console.error(`用例json文件不存在: ${jsonFile}`);
    } else {
      // 定义目标文件路径
      const targetFilePath = path.join(attachmentsPath, path.basename(jsonFile));

      // 复制文件
      fs.copyFileSync(jsonFile, targetFilePath);
      console.log(`文件已复制到: ${targetFilePath}`);
    }

    // 收集 Playwright HTML 报告到 attachments（平台收集后可在报告附件中查看）
    collectHtmlReport(projPath, attachmentsPath, htmlReportDir);

    // 解析 JSON 文件并处理结果
    const testResults = parseJsonFile(projPath, jsonFile, cases);
    Object.assign(results, testResults);
    return testResults;
  } finally {
    // 每条命令结束后仅清理当前进程自己的 wrapper，失败路径也执行。
    cleanupScreenshotWrapperConfig(projPath);
  }
}

export function groupTestCasesByPath(
  testcases: string[],
): Record<string, string[]> {
  const groupedTestCases: Record<string, string[]> = {};

  testcases.forEach((testcase) => {
    let path: string;
    let name: string = "";

    // 检查测试用例是否包含问号
    const questionMarkIndex = testcase.indexOf("?");
    if (questionMarkIndex !== -1) {
      // 如果有问号，分割路径和名称
      path = testcase.substring(0, questionMarkIndex);
      name = testcase.substring(questionMarkIndex + 1);
    } else {
      // 如果没有问号，路径是整个测试用例，名称为空字符串
      path = testcase;
    }

    // 如果路径不存在，则初始化一个空数组
    if (!groupedTestCases[path]) {
      groupedTestCases[path] = [];
    }

    // 将测试用例名称添加到对应路径的数组中
    groupedTestCases[path].push(name);
  });

  log.info("Grouped test cases by path: ", groupedTestCases);

  return groupedTestCases;
}

// Playwright 原生状态 → TestSolar ResultType 的映射关系
// Playwright 官方状态取值：'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted'
// 其中 'skipped' 必须映射为 IGNORED，避免与 FAILED 混淆；
// 'timedOut' / 'interrupted' 归为 FAILED；其余未知状态按 UNKNOWN 处理以便定位问题。
export function mapPlaywrightStatus(status: string | undefined | null): ResultType {
  switch ((status || "").toLowerCase()) {
    case "passed":
      return ResultType.SUCCEED;
    case "skipped":
      return ResultType.IGNORED;
    case "failed":
    case "timedout":
    case "interrupted":
      return ResultType.FAILED;
    default:
      return ResultType.UNKNOWN;
  }
}

// 根据 ResultType 获取对应的日志等级，跳过/未知场景不使用 ERROR 以避免误判为失败
export function getLogLevelByResultType(resultType: ResultType): LogLevel {
  if (resultType === ResultType.FAILED) {
    return LogLevel.ERROR;
  }
  return LogLevel.INFO;
}

export function createTestResults(
  output: Record<string, SpecResult[]>,
  testIdentifiers: string[],
): TestResult[] {
  const testResults: TestResult[] = [];
  const casePrefix = getTestcasePrefix();
  
  // 检查是否为 fileMode
  const fileMode = process.env.TESTSOLAR_TTP_FILEMODE == "1";
  const runAllCases = process.env.TESTSOLAR_TTP_RUNALLCASES?.toLowerCase() === "1" || 
                      process.env.TESTSOLAR_TTP_RUNALLCASES?.toLowerCase() === "true";
  
  // 首先找出参考失败用例（output中的key不在testIdentifiers中的）
  let referenceFailedTest: TestResult | null = null;
  
  // 处理output中的所有测试用例
  for (const [testCase, results] of Object.entries(output)) {
    // 构建完整的测试路径
    const fullTestPath = `${casePrefix}${testCase}`;
    
    // 判断当前测试用例是否在testIdentifiers中
    let isInTestIdentifiers = testIdentifiers.includes(testCase);
    
    // 在 fileMode 下，需要检查测试用例是否属于指定的文件
    if (fileMode && !isInTestIdentifiers) {
      // 提取测试用例的文件路径部分（问号之前的部分）
      const testFilePath = testCase.split('?')[0];
      isInTestIdentifiers = testIdentifiers.includes(testFilePath);
    }

    if (runAllCases && !isInTestIdentifiers) {
      isInTestIdentifiers = true;
    }
    
    // 处理每个结果
    for (const result of results) {
      const testPath = encodeQueryParams(fullTestPath);
      const test = new TestCase(testPath, { "owner": result.owner || "", "description": result.description || "" });
      
      const startTime = new Date(result.startTime * 1000).toISOString();
      const endTime = new Date(result.endTime * 1000).toISOString();
      const resultType = mapPlaywrightStatus(result.result);
      const message = result.message || "";
      const content = result.content || "";
      const attachments = result.attachments || [];

      const testLog = new TestCaseLog(
        startTime,
        getLogLevelByResultType(resultType),
        content,
        attachments,
        undefined,
        undefined,
      );

      const testStep = new TestCaseStep(
        startTime,
        endTime,
        "Step title",
        resultType,
        [testLog],
      );

      const testResult = new TestResult(
        test,
        startTime,
        endTime,
        resultType,
        message,
        [testStep],
      );
      
      // 如果该测试不在testIdentifiers中且结果是失败的，将其作为参考失败用例
      if (!isInTestIdentifiers && resultType === ResultType.FAILED && !referenceFailedTest) {
        referenceFailedTest = testResult;
      }
      
      // 如果该测试在testIdentifiers中，将结果添加到testResults
      if (isInTestIdentifiers) {
        testResults.push(testResult);
      }
    }
  }

  // 确保每个testIdentifier都有对应的测试结果
  for (const identifier of testIdentifiers) {
    // 检查是否已经在结果中
    const hasResult = testResults.some(result => {
      // 去除casePrefix，然后解码比较
      const decodedPath = decodeURIComponent(result.Test.Name.replace(casePrefix, ''));
      return decodedPath === identifier;
    });
    
    // 如果没有结果并且有参考失败用例，则创建一个相应的失败结果
    if (!hasResult && referenceFailedTest) {
      // 创建一个新的TestCase，使用identifier作为path
      const fullIdentifierPath = encodeQueryParams(`${casePrefix}${identifier}`);
      const newTest = new TestCase(fullIdentifierPath, {
        owner: referenceFailedTest.Test.Attributes.owner,
        description: referenceFailedTest.Test.Attributes.description
      });
      
      // 创建一个新的TestResult，复制参考失败测试的其他属性
      const newResult = new TestResult(
        newTest,
        referenceFailedTest.StartTime,
        referenceFailedTest.EndTime,
        ResultType.FAILED, // 确保是失败状态
        `No test results found for this identifier: ${identifier}`, // 自定义消息
        referenceFailedTest.Steps.slice() // 复制steps数组
      );
      
      // 添加到结果数组
      testResults.push(newResult);
    }
  }

  return testResults;
}


export function getTestcasePrefix() {
  const testcasePrefix = process.env.TESTSOLAR_TTP_TESTCASE_PREFIX || "";
  if (testcasePrefix === "") {
    return "";
  }
  const normalizedTestcasePrefix = testcasePrefix.endsWith('/') ? testcasePrefix : testcasePrefix + '/';
  return normalizedTestcasePrefix;
}


export function parsePlaywrightReport(jsonData: string): LoadError[] {
  try {
    const report = JSON.parse(jsonData) as PlaywrightReport;
    const loadErrors: LoadError[] = [];

    // 处理错误信息
    if (report.errors.length > 0) {
      report.errors.forEach((error) => {
        const rawMessage = error.message || error.stack || "";
        const errorMessage = rawMessage.split('\n')[0];
        let solution = "";

        // 提取建议的解决方案
        if (rawMessage.includes('Instead change')) {
          solution = (rawMessage.split('\n')[1] || "").trim();
        }

        // 创建错误名称和完整消息（config 加载失败、No tests found 等错误没有 location）
        const errorName = error.location
          ? `${error.location.file}:${error.location.line}:${error.location.column}`
          : "playwright-error";
        const fullErrorMessage = solution
          ? `${errorMessage}\n解决方案: ${solution}`
          : errorMessage;

        const loadError = new LoadError(
          errorName,       // Name属性
          fullErrorMessage // Message属性
        );

        loadErrors.push(loadError);
      });
    }

    // 如果没有测试运行，添加一个通用错误
    if (report.stats.expected === 0 && report.errors.length > 0) {
      loadErrors.push(
        new LoadError(
          "playwright-test-load-error",
          "由于导入错误，没有测试用例被扫描。请先修复以上错误。"
        )
      );
    }

    return loadErrors;

  } catch (e) {
    // 解析JSON失败时返回一个错误
    const parseError = new LoadError(
      "playwright-json-parse-error",
      `解析JSON数据失败: ${e instanceof Error ? e.message : String(e)}`
    );

    return [parseError];
  }
}

// 扫描目录中的Playwright测试文件（排除node_modules）
export function scanPlaywrightTestFiles(directory: string): string[] {
  const testCases: string[] = [];
  // 匹配Playwright测试文件的模式
  const testPattern = /test\(['"`]/;

  function readDirRecursive(dir: string) {
    // 如果路径中包含node_modules，则跳过该目录
    if (dir.includes("node_modules")) {
      return;
    }

    try {
      const files = fs.readdirSync(dir);

      files.forEach((file) => {
        const fullPath = path.join(dir, file);
        const stat = fs.statSync(fullPath);

        if (stat.isDirectory()) {
          readDirRecursive(fullPath);
        } else if (file.endsWith(".spec.js") || file.endsWith(".spec.ts") || 
                   file.endsWith(".test.js") || file.endsWith(".test.ts") ||
                   file.endsWith(".e2e.js") || file.endsWith(".e2e.ts")) {
          const content = fs.readFileSync(fullPath, "utf-8");
          if (testPattern.test(content)) {
            testCases.push(fullPath);
          }
        }
      });
    } catch (error) {
      console.error(`Error reading directory ${dir}:`, error);
    }
  }

  readDirRecursive(directory);
  return testCases;
}

export async function createRunningTestResults(
  path: string,
  names: string[],
  reporter: Reporter,
): Promise<void>{
  const testResults: TestResult[] = [];
  const casePrefix = getTestcasePrefix();
  const currentTime = new Date().toISOString();
  
  // 遍历每个测试名称
  for (const name of names) {
    // 构建完整测试用例路径
    const fullTestCase = name ? `${path}?${name}` : path;
    
    // 创建TestCase实例
    const test = new TestCase(
      encodeQueryParams(`${casePrefix}${fullTestCase}`), 
      {}
    );
    
    // 创建测试日志
    const testLog = new TestCaseLog(
      currentTime,
      LogLevel.INFO,
      "",
      [], // 无附件
      undefined, // 无断言错误
      undefined, // 无运行时错误
    );
    
    // 创建测试步骤
    const testStep = new TestCaseStep(
      currentTime, // 开始时间
      undefined, // 结束时间设为相同值，因为测试仍在运行
      "",
      ResultType.RUNNING,
      [testLog],
    );
    
    // 创建测试结果
    const testResult = new TestResult(
      test,
      currentTime, // 开始时间
      currentTime, // 结束时间设为相同值，因为测试仍在运行
      ResultType.RUNNING, // 结果类型设为RUNNING
      "", // 状态消息
      [testStep],
    );
    
    // 添加到结果数组
    testResults.push(testResult);
  }
  for (const result of testResults) {
    await reporter.reportTestResult(result);
  }
}
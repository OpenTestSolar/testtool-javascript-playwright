import * as fs from "fs";
import * as path from "path";

import Reporter from "testsolar-oss-sdk/src/testsolar_sdk/reporter";
import log from 'testsolar-oss-sdk/src/testsolar_sdk/logger';

import {
    executeCommands,
    createTestResults,
    generateCommands,
    groupTestCasesByPath,
    getTestcasePrefix,
    createRunningTestResults,
    cleanupScreenshotWrapperConfig
} from "./utils";

export async function runTestCase(runParamFile: string): Promise<void> {
    log.info("Pipe file: ", runParamFile);
    const fileContent = fs.readFileSync(runParamFile, "utf-8");
    const data = JSON.parse(fileContent);
    log.info(`Pipe file content:\n${JSON.stringify(data, null, 2)}`);
    const testSelectors = data.TestSelectors || [];
    let projPath = data.ProjectPath;
    const taskId = data.TaskId;

    // 默认true， 有值则为false
    const fileMode = process.env.TESTSOLAR_TTP_FILEMODE == "1";
  
    // 创建附件目录
    const attachmentsPath = path.join(projPath, "attachments");
    if (!fs.existsSync(attachmentsPath)) {
        fs.mkdirSync(attachmentsPath, { recursive: true });
    }

    const relPath = process.env.TESTSOLAR_TTP_RELPATH || "";
    if (relPath !== "") {
        log.info(`Relative path: ${relPath}`);
        projPath = path.join(projPath, relPath);
        
        // 进入projPath目录
        process.chdir(projPath);
    }
  
    const testcasePrefix = getTestcasePrefix();
    const reporter = new Reporter(taskId, data.FileReportPath);


    // 检查是否运行所有测试用例
    const runAllCases = process.env.TESTSOLAR_TTP_RUN_ALL_CASES;
    
    if (runAllCases) {
        log.info("Running all test cases with one command...");
        
        // 为所有测试生成一个唯一的 JSON 文件名
        const jsonName = `test_pid_${process.pid}.json`;
        
        // 为所有测试用例生成命令
        const { command, testIdentifiers } = generateCommands(
            "", // 空路径表示所有文件
            [], // 空数组表示所有测试
            jsonName
        );
        
        // 上报所有选择的测试用例为运行中状态
        if (testSelectors.length > 0) {
            createRunningTestResults("", testSelectors, reporter);
        }
        
        // 执行命令并解析结果
        const testResults = await executeCommands(
            projPath,
            command,
            testIdentifiers.length > 0 ? testIdentifiers : testSelectors,
            jsonName,
            attachmentsPath,
        );
        
        // 创建并上报测试结果
        const results = createTestResults(testResults, testSelectors);
        for (const result of results) {
            await reporter.reportTestResult(result);
        }
    } else {
        // 原有逻辑 - 按文件和测试用例执行
        // 新的 selector 列表
        const newSelectors: string[] = [];

        // 遍历 testSelectors
        testSelectors.forEach((selector: string) => {
            if (testcasePrefix && selector) {
                // 去掉前缀
                const newSelector = selector.replace(new RegExp(`^${testcasePrefix}`), "");
                newSelectors.push(newSelector);
            } else {
                // 如果前缀为空或 selector 为空，直接添加到新的列表中
                newSelectors.push(selector);
            }
        });

        if (fileMode) {
            // fileMode: 直接运行文件，不解析具体测试用例
            log.info("TESTSOLAR_TTP_FILEMODE is set, running files directly");
            
            // 按照文件对用例进行分组，但在fileMode下每个文件运行所有测试
            const caseLists = groupTestCasesByPath(newSelectors);
          
            // 对每个文件生成命令行
            for (const [casePath, testcases] of Object.entries(caseLists)) {
                try {
                    // 上报用例运行状态
                    createRunningTestResults(casePath, testcases, reporter);
                
                    // 执行命令并解析用例生成的 JSON 文件
                    log.info(`当前进程ID: ${process.pid}`)
                    const jsonName = casePath.replace(/\//g, "_") + "_pid_" + process.pid + ".json";
                    // 在fileMode下，只运行文件，不指定具体测试用例
                    // eslint-disable-next-line @typescript-eslint/no-unused-vars
                    const { command, testIdentifiers } = generateCommands(casePath, [], jsonName);
                    // 注意：在fileMode下，testIdentifiers不会被使用，但仍需要解构以保持函数接口一致性
                    const testResults = await executeCommands(
                        projPath,
                        command,
                        [casePath], // 在fileMode下，使用文件路径作为标识符
                        jsonName,
                        attachmentsPath,
                    );
                    
                    const results = createTestResults(testResults, [casePath]);
                    for (const result of results) {
                        await reporter.reportTestResult(result);
                    }
                } catch (err) {
                    const msg = err instanceof Error ? err.message : "Unknown error";
                    log.error(`执行用例文件 ${casePath} 失败: ${msg}，继续执行下一个`);
                }
            }
        } else {
            // 按照文件对用例进行分组
            const caseLists = groupTestCasesByPath(newSelectors);
          
            // 对每个文件生成命令行
            for (const [casePath, testcases] of Object.entries(caseLists)) {
                try {
                    // 上报用例运行状态
                    createRunningTestResults(casePath, testcases, reporter);
                
                    // 执行命令并解析用例生成的 JSON 文件
                    log.info(`当前进程ID: ${process.pid}`)
                    const jsonName = casePath.replace(/\//g, "_") + "_pid_" + process.pid + ".json";
                    const { command, testIdentifiers } = generateCommands(casePath, testcases, jsonName);
                    const testResults = await executeCommands(
                        projPath,
                        command,
                        testIdentifiers,
                        jsonName,
                        attachmentsPath,
                    );
                    
                    const results = createTestResults(testResults, testIdentifiers);
                    for (const result of results) {
                        await reporter.reportTestResult(result);
                    }
                } catch (err) {
                    const msg = err instanceof Error ? err.message : "Unknown error";
                    log.error(`执行用例文件 ${casePath} 失败: ${msg}，继续执行下一个`);
                }
            }
        }
    }

    // 清理自动生成的截图 wrapper config，避免污染用户工程目录
    cleanupScreenshotWrapperConfig(projPath);
}

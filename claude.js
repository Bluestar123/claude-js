import readline from 'readline'
import dotenv from 'dotenv'
// 引入 与大模型交互的客户端类
import { OpenAI } from 'openai'
import path from 'path'
import fsp from 'fs/promises' // 读写文件
// 开启子进程， 同步或者异步命令
import { spawn, spawnSync } from 'child_process'
import iconv from 'iconv-lite'

// 加载.env 配置文件，并允许覆盖已经存在的环境变量
dotenv.config({ override: true })

const openaiClient = new OpenAI({
    baseURL: 'https://api.deepseek.com',
    apiKey: process.env.DEEPSEEK_API_KEY,
})

// 引入 mcp模块
import { connectMcpServer, getMcpOpenAITools, isMcpTool, callMcpTool, closeMcpConnection } from './mcp_client.js'
// skill 相关
import { loadSkills, enrichSystem, parseSlash, getSkill } from './skills.js'


// 系统提示角色
const SYSTEM_PROMPT_BASE = `You are a helpful assistant.
当需要执行某些操作时可以跳用mcp工具
`
// 系统指令
let agentSystemInstruction = SYSTEM_PROMPT_BASE

// 后台拉起子进程注册表
const backgroundProcesses = new Map()

const rl = readline.createInterface({
    input: process.stdin, // 标准输入流
    output: process.stdout, // 标准输出流
    terminal: true // 是否启用终端模式
})


// 定义工作区，位于当前目录下面的workspace文件夹中
const WORKSPACE_ROOT = path.resolve(process.cwd(), 'workspace')


function isDescendantOrSameDirectory(candidatePath) {
    const targetAbs = path.resolve(candidatePath)
    if (WORKSPACE_ROOT === targetAbs) return true
    // 计算目标路径相对于工作区根目录相对路径
    const relative = path.relative(WORKSPACE_ROOT, targetAbs)
    // 不是空，不是.. 开头， 也不是绝对路径，说明在工作区内，可以操作
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

function resolvePathInsideWorkspace(relativePath) {
    // 解析相对路径，得到工作区里的绝对路径
    const candidatePath = path.resolve(WORKSPACE_ROOT, relativePath)
    // 如果解析后的路径不在工作区，意味着路径越界
    if (!isDescendantOrSameDirectory(candidatePath)) {
        throw new Error('路径越界', candidatePath)
    }
    return candidatePath
}
// 文本读取工具实现
class ReadText {
    async run({ path: relativePath }) {
        try {
            return await fsp.readFile(resolvePathInsideWorkspace(relativePath), 'utf-8')
        } catch (err) {
            // 如果找不到文件，返回自定义提示，否则返回异常原因
            return err.code === 'ENOENT' ? 'File not found' : err.message
        }
    }
}

class WriteText {
    async run({ path: relativePath, content }) {
        try {
            // 接续目标文件的绝对路径
            const absolute = resolvePathInsideWorkspace(relativePath)
            // 确保目录存在，recursive: true 表示递归创建目录
            await fsp.mkdir(path.dirname(absolute), { recursive: true })
            await fsp.writeFile(absolute, content, 'utf-8')
            return 'File written successfully'
        } catch (err) {
            // 如果找不到文件，返回自定义提示，否则返回异常原因
            return err.code === 'ENOENT' ? 'File not found' : err.message
        }
    }
}


class EditText {
    // 编辑文件内容，路径，旧文本，新文本
    async run({ path: relativePath, oldText, newText }) {
        try {
            // 接续目标文件的绝对路径
            const absolute = resolvePathInsideWorkspace(relativePath)
            // utf8 格式读取文件内容
            const before = await fsp.readFile(absolute, 'utf-8')
            // 检查原来的文件内容是否包含被替换的内容，如果没有就给出提示
            if (!before.includes(oldText)) {
                return 'Old text not found in file'
            }
            await fsp.writeFile(absolute, before.replace(oldText, newText), 'utf-8')
            return '成功替换'
        } catch (err) {
            // 如果找不到文件，返回自定义提示，否则返回异常原因
            return err.code === 'ENOENT' ? 'File not found' : err.message
        }
    }
}

class ListDir {
    async run({ path: relativePath }) {
        try {
            // 接续目标文件的绝对路径
            const absolute = resolvePathInsideWorkspace(relativePath)

            const stat = await fsp.stat(absolute)
            if (!stat.isDirectory()) {
                return 'Path is not a directory'
            }
            // 读取目录内容,带文件类型
            const files = await fsp.readdir(absolute, { withFileTypes: true })
            files.sort((a, b) => a.name.localeCompare(b.name))
            const rows = files.map(entry => `${entry.isDirectory() ? '目录：' : '文件：'
                } ${entry.name}`)

            return rows.length > 0 ? rows.join('\n') : 'No files found'
        } catch (err) {
            // 如果找不到文件，返回自定义提示，否则返回异常原因
            return err.code === 'ENOENT' ? 'File not found' : err.message
        }
    }
}


// 定义工具,每个工具的用途和参数结构
// 放本地自带的工具列表
const LOCAL_MODEL_TOOL_DEFINATIONS = [
    {
        type: 'function',
        function: {
            name: 'readFile',
            description: 'Read the content of a file',
            parameters: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: 'The path to the file to read',
                    },
                },
                required: ['path'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'writeFile',
            description: 'Write content to a file',
            parameters: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: 'The path to the file to write',
                    },
                    content: {
                        type: 'string',
                        description: 'The content to write to the file',
                    },
                },
                required: ['path', 'content'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'editFile',
            description: 'Edit content in a file',
            parameters: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: 'The path to the file to edit',
                    },
                    oldText: {
                        type: 'string',
                        description: 'The content to edit in the file',
                    },
                    newText: {
                        type: 'string',
                        description: 'The new content to replace the old text',
                    },
                },
                required: ['path', 'oldText', 'newText'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'listDir',
            description: 'List files in a directory',
            parameters: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: 'The path to the directory to list',
                    },
                },
                required: ['path'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'runCommand',
            description: `Run a command in the shell, 不要cd切换目录，
            短命令阻塞直至结束，疑似开发服务器designing会在后台拉起，
            长命令会启动一个后台进程，并返回进程ID和命令，输出会通过日志查看
            常驻： pnpm dev\ npm start\ falsk run 等后台运行，约8s后回传pid与启动阶段日志,
            task_list: '列出所有后台任务',
            task_logs <pid> '查看后台任务日志', 
            task_stop <pid> '停止后台任务',
            `,
            parameters: {
                type: 'object',
                properties: {
                    command: {
                        type: 'string',
                        description: 'The command to run， 例如 ls -la',
                    },
                },
                required: ['command'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'readSkill',
            description: 'Read the content of a skill,加载完整正文',
            parameters: {
                type: 'object',
                properties: {
                    skill: {
                        type: 'string',
                        description: 'The name of the skill to read',
                    },
                },
                required: ['skill'],
            },
        },
    },
]
// 定义变量，当前激活的工具定义
let activeModelToolDefinitions = [...LOCAL_MODEL_TOOL_DEFINATIONS]

function refreshModelToolDefinitions() {
    // 合并本地工具和mcp工具列表
    activeModelToolDefinitions = [...LOCAL_MODEL_TOOL_DEFINATIONS, ...getMcpOpenAITools()]
}

// 将子进程的输出结果进行解码
function decodeResultBuffer(buffer) {
    if (!buffer || buffer.length === 0)
        return ''
    if (process.platform === 'win32') return iconv.decode(buffer, 'cp936')
    return buffer.toString('utf-8')
}
// 开发环境长时间运行的命令
const LONG_RUNNING_HINTS = [
    'dev',
    'start',
    'serve',
    'server',
    'watch',
    'run server',
    'runserver',
    'preview',
    'nodemon',
    'uvicorn',
    'gunicorn',
    'flask run',
    'django runserver',
    'vite',
    'webpack',
    '--watch',
    '--hot'
]

function looksLikeLongrunningCommand(command) {
    const normalized = command.trim().toLowerCase()
    return LONG_RUNNING_HINTS.some(hint => normalized.includes(hint))
}

// 绑定流到缓冲区数组
function bindStreamToBuffers(stream, buffers) {
    // 监听 可读流数据
    stream.on('data', data => {
        buffers.push(data)
    })
}
// 定义用户审批函数，用户执行shell命令前 用户进行审批
function askCommandApproval(command) {
    // 返回异步审批
    return new Promise((resolve) => {
        // 定义潜逃提示词函数，如果用户输入无效，递归调用
        const prompt = () => {
            console.log(`\n[命令审批] 即将执行`)
            console.log(` ${command}`)
            console.log('1. 本次同意')
            console.log('2. 永久同意')
            console.log('3. 拒绝')
            rl.question('请选择1、2、3\n', (answer) => {
                const choice = answer.trim()
                if (choice === '1') resolve({ approve: true })
                else if (choice === '2') {
                    alwaysApproveCommands = true
                    console.log('永久同意执行该命令, 不再询问')
                    resolve({ approve: true })
                }
                else if (choice === '3') resolve({ approve: false })
                else {
                    console.log('无效的选择，请重新输入')
                    prompt()
                }
            })
        }
        prompt()
    })
}
// 是否全部统一审批
let alwaysApproveCommands = false
class RunCommand {
    handleBackgroundTaskControlCommand(command) {
        // 判断是否是 tasklist 指令，不区分大小写，后面可带空格或行尾
        if (/^task_list(\s|$)/i.test(command)) {
            if (backgroundProcesses.size === 0) {
                return 'No background tasks found'
            }
            return 'List of background tasks:\n' + Array.from(backgroundProcesses.keys()).join('\n')
        }
        // 匹配pid志龙，获取制定后台进程的日志
        const logsMatch = /^task_logs\s+(\d+)\s*$/i.exec(command.trim())
        if (logsMatch) {
            // 从匹配结果中获取pid进程数字，拿到pid
            const pid = Number.parseInt(logsMatch[1], 10)
            if (!backgroundProcesses.has(pid)) return `未登记的后台 pid ：${pid}`
            // 获取pid对应的缓冲区
            const { buffers } = backgroundProcesses.get(pid)
            const text = tailTextLines(buffersToText(buffers), CONFIG.backgroundLogPreviewLines)
            return `[PID ${pid} 最近的输出] \n ${text || '(暂无输出)'}`
        }

        const stopMatch = /^task_stop\s+(\d+)\s*$/i.exec(command.trim())
        if (stopMatch) {
            // 从匹配结果中获取pid进程数字，拿到pid
            const pid = Number.parseInt(stopMatch[1], 10)
            if (!backgroundProcesses.has(pid)) return `未登记的后台 pid ：${pid}`
            const { child } = backgroundProcesses.get(pid)
            try {
                if (process.platform === 'win32') {
                    spawnSync(`taskkill /PID ${pid} /F`, { shell: true, stdio: 'ignore' })
                } else {
                    process.kill(-pid, 'SIGKILL')
                }

                return `Task ${pid} stopped`
            } catch (err) {
                child.kill('SIGKILL')
            }
            backgroundProcesses.delete(pid)
            return `Task ${pid} stopped`
        }
        return null
    }
    // 异步方式运行commandline命令，接受包含command字段
    async run({ command }) {
        // 处理后台任务控制命令
        const backgroundTaskControlreply = this.handleBackgroundTaskControlCommand(command)
        // 如果是后台任务控制命令，返回结果
        if (backgroundTaskControlreply) return backgroundTaskControlreply
        // 用户审批
        if (!alwaysApproveCommands) {
            // 异步请求用户命令行命令进行批准
            const decision = await askCommandApproval(command)
            // 用户拒绝
            if (!decision.approve) {
                return '命令已拒绝 ' + command
            }
        }


        if (looksLikeLongrunningCommand(command)) {
            // 异步方式运行
            return this.runBackgroundCommandLine(command)
        }
        return this.runBlockingCommandLine(command)
    }
    async runBackgroundCommandLine(command) {
        // 创建子进程输出的缓冲区数组,自己拼接
        const buffers = []
        // spawn 启动新的子进程
        const child = spawn(command, {
            shell: true,
            cwd: WORKSPACE_ROOT,
            stdio: ['ignore', 'pipe', 'pipe'] // 配置子进程标准输入 忽略，标准输出和错误输出到管道，可以自己处理
        })
        // 绑定子进程标准输出流到buffers缓存区数组中
        bindStreamToBuffers(child.stdout, buffers)
        bindStreamToBuffers(child.stderr, buffers)
        // 获取子进程的 pid
        const pid = child.pid
        // 将子进程添加到后台进程注册表， 存储
        backgroundProcesses.set(pid, {
            child,
            buffers,
            command
        })
        // 当子进程退出时，从后台进程注册表中删除
        child.once('exit', () => {
            backgroundProcesses.delete(pid)
        })
        // 等待子进程启动完成
        await delay(CONFIG.backgroundWarmupMs)
        const output = buffers.length > 0 ? Buffer.concat(buffers).toString('utf-8') : '(暂无输出)'
        return `已经在后台成功启动子进程 ${pid}\n命令：${command}\n输出：${output}`
    }
    // 同步运行 command 命令，返回命令执行结果
    runBlockingCommandLine(command) {
        const result = spawnSync(command, {
            shell: true,
            cwd: WORKSPACE_ROOT,
            encoding: 'buffer',
            maxBuffer: 1 * 1024 * 1024
        })
        if (result.error?.code === 'TIMEOUT') {
            return 'Command timed out'
        }
        let merged = result.stdout?.length ? decodeResultBuffer(result.stdout) : 'stdout is empty'

        // 没有错误，合并输出
        if (result.stderr?.length) {
            merged += `\n[stderr]: ${decodeResultBuffer(result.stderr)}`
        }
        return result.status !== 0 ?
            `Command failed with status ${result.status}\n${merged}` : merged
    }
}

class ReadSkill {
    async run({ skill: skillName }) {
        const skill = getSkill(skillName)
        return skill ? skill.body : 'Skill not found'
    }
}
const toolhandlerByName = {
    readFile: new ReadText(),
    writeFile: new WriteText(),
    editFile: new EditText(),
    listDir: new ListDir(),
    runCommand: new RunCommand(),
    readSkill: new ReadSkill(),
}

// 定义askline，返回 promise ，用于异步获取用户输入
const askLine = () => {
    return new Promise((resolve) => {
        // 用户输入完按回车，resolve 输入内容
        rl.question("User:", resolve)
    })
}

// 定义 一步函数，驱动智能体 连续推理，知道获的文件回复
const CONFIG = {
    agentMaxSteps: 100,
    backgroundWarmupMs: 8000, // 后台预热时间，单位毫秒
    backgroundLogPreviewLines: 50 // 后台任务日志预览行数   
}

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
}

function buffersToText(buffers) {
    const chunks = buffers.filter(chunk => chunk !== null)
    return chunks.length > 0 ? decodeResultBuffer(Buffer.concat(chunks)) : ''
}

// 获取文本的最后几行
function tailTextLines(text, lines) {
    if (!text) return ''
    return text.split(/\r?\n/).slice(-lines).join('\n')
}

// 定义一步函数，
async function executeSingleToolCall(toolCallPayload) {
    // 获取本次工具调用的名称。writeFile
    const name = toolCallPayload.function.name
    let parsedArgs = {}
    try {
        parsedArgs = JSON.parse(toolCallPayload.function.arguments)
    } catch (err) {
    }
    // 存放工具调用结果的变量
    let textResult
    if (isMcpTool(name)) {
        textResult = await callMcpTool(name, parsedArgs)
    } else {
        const handler = toolhandlerByName[name]
        // 判断是否有工具处理器
        textResult = handler ? await handler.run(parsedArgs) : 'Tool not found'
    }

    return {
        role: 'tool',
        tool_call_id: toolCallPayload.id,
        content: textResult,
        name
    }
}



async function runAgentUntilreplayOrMaxSteps(messages) {
    let step = 0
    while (step < CONFIG.agentMaxSteps) {
        step++
        // 发送消息请求回复
        const completion = await openaiClient.chat.completions.create({
            model: 'deepseek-v4-pro',
            messages,
            tools: activeModelToolDefinitions, // 给模型使用工具的能力
            tool_choice: 'auto', // 自动选择工具
        })

        const assistentMessage = completion.choices[0].message
        // 把助手信息添加到消息列表中
        messages.push(assistentMessage)

        // 获取本轮助手消息的工具调用
        const calls = assistentMessage.tool_calls
        // 如果没有工具调用，则返回助手消息内容
        if (!calls || calls.length === 0) {
            return assistentMessage.content
        }

        // 并发执行工具调用， 等待工具调用结果后返回
        // const toolResponses = await Promise.all(calls.map(executeSingleToolCall))

        // 判断是否存在顺序执行，写 读，不能并行
        const sequential = calls.some(tool_call => tool_call.function.name === 'runCommand')
        let toolResponses = []
        // 如果要串行
        if (sequential) {
            // 按顺序调用，将结果放到数组中
            for (const tool_call of calls) {
                const res = await executeSingleToolCall(tool_call)
                toolResponses.push(
                    res
                )
            }
        } else {
            toolResponses = await Promise.all(calls.map(executeSingleToolCall))
        }


        for (const toolResponse of toolResponses) {
            messages.push(toolResponse)
        }
    }
    return {
        role: 'assistant',
        content: '对话步数已达上限'
    }
}

// 异步主函数
async function main() {

    // 创建工作区目录
    await fsp.mkdir(WORKSPACE_ROOT, { recursive: true })

    // 异步加载所有技能
    await loadSkills()
    agentSystemInstruction = enrichSystem(SYSTEM_PROMPT_BASE)
    // 当claude启动时 ，链接mcp服务
    try {
        // 链接mcp 后，刷新工具列表
        await connectMcpServer()
        refreshModelToolDefinitions()
    } catch (error) {
        console.error('Failed to connect to MCP server:', error.message)
    }

    // 无限循环，持续读取用户输入
    for (; ;) {
        const messages = [
            { role: 'system', content: agentSystemInstruction }
        ]
        // 等用户输入完成
        const line = await askLine()

        const input = line.trim()
        // 忽略空行
        if (!input) {
            continue
        }
        // 如果用户输入 q | quit，则退出循环
        if (input === 'q' || input === 'quit') {
            rl.close()
            await closeMcpConnection().catch(error => {
                console.error('Failed to close MCP connection:', error.message)
            })
            break
        }
        // 解析用户输入的/命令
        const slash = parseSlash(line)
        const userContent = slash ?
            `请安Skill/${slash.skill.name}执行:\n\n ${slash.skill.body}` + `${slash.args ? '\n\n用户补充:\n\n' : ''}${slash.args}` : line


        messages.push({ role: 'user', content: userContent })
        // 调用 openai的api，发送消息获取回复
        const reply = await runAgentUntilreplayOrMaxSteps(messages)

        if (reply) {
            console.log(`Assistant: ${reply} `)
        }

        // const completion = await openaiClient.chat.completions.create({
        //     model: 'deepseek-v4-pro',
        //     messages,
        // })
        // const reply = completion.choices[0].message.content
        // console.log(`Assistant: ${ reply } `)
        // messages.push({ role: 'assistant', content: reply })
    }
}

main().catch(console.log)
import path from 'path'
import { fileURLToPath } from 'url'
import { Client } from '@modelcontextprotocol/sdk/client'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

// 获取服务端脚本路径
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SERVER_SCRIPT = path.join(__dirname, 'mcp_server.js')

let client = null// 全局mcp client 实例
// mcp 服务端工具集合，，， 这个是mcp服务提供的，区分自己写的工具还是mcp提供的
const toolNames = new Set()
// openai 工具定义
let openAIToolDefinitions = []

// 将mcp工具转换成openai格式
function mcpToolToOpenAI(tool) {
    const schema = tool.inputSchema || { type: 'object', properties: {} }
    return {
        type: 'function',
        function: {
            name: tool.name,
            description: tool.description || 'mcp 工具',
            parameters: schema
        }
    }
}

export async function connectMcpServer() {
    if (client) return {
        client,
        toolNames
    }
    // 创建transport，用于连接服务器
    const transport = new StdioClientTransport({
        command: process.execPath,//指定 nodejs 可执行的文件路径
        args: [SERVER_SCRIPT],//启动mcp服务器脚本路径
        cwd: path.dirname(SERVER_SCRIPT),
        stderr: 'pipe'
    })
    client = new Client({ name: 'mcp-client', version: '1.0.0' })
    // 与服务端建立连接，原理是启动一个子进程，在子进程运行服务器的脚本
    await client.connect(transport)
    // 获取mcp服务的工具列表
    const { tools } = await client.listTools()
    // 工具转换成openai格式
    openAIToolDefinitions = tools.map(mcpToolToOpenAI)
    toolNames.clear()
    // 把最新的每个工具的名称添加到工具名称集合中
    toolNames.add(...tools.map(tool => tool.name))
    // console.log('MCP Server connected and tools loaded:', [...toolNames].join(','))
    return {
        client,
        toolNames,
        openAIToolDefinitions
    }
}

export function getMcpOpenAITools() {
    return openAIToolDefinitions
}
export function isMcpTool(name) {
    return toolNames.has(name)
}

/**
 * 将mcp工具结果转换成文本
 * @param {any} result mcp工具结果
 * @returns {string} 文本结果
 */
function mcpResultToText(result) {
    if (!result?.content?.length) return 'mcp tool no result'
    return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

export async function callMcpTool(name, args) {
    if (!client) throw new Error('MCP client is not connected')
    const result = await client.callTool({
        name,
        arguments: args
    })
    return mcpResultToText(result)
}

export async function closeMcpConnection() {
    if (client) {
        await client.close()
        client = null
        toolNames.clear()
        openAIToolDefinitions = []
    }
}

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
// mcp 传输方式
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
// 验证格式
import { z } from 'zod'

// 创建mcp服务
const server = new McpServer({
    name: 'greeting-server', // 服务名称
    version: '1.0.0',
})

server.registerTool(
    "greet", // 工具名称
    {
        description: '通过名字像某人问好 Greet someone',
        // 工具参数定义
        inputSchema: z.object({
            name: z.string().describe('The name of the person to greet'),
        }),
    },
    async ({ name }) => {
        return {
            content: [
                {
                    type: 'text',
                    text: `Hello, ${name}!`,
                }
            ]
        }
    }
)

async function main() {
    // 创建标准输入输出
    const transport = new StdioServerTransport()
    // 连接服务
    await server.connect(transport)
}
main().catch(err => {
    console.error(err)
    process.exit(1)
})
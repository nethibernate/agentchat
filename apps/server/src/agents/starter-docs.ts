// The skeleton a new collaboration group starts with (docs/collaboration.md §8.1):
// one place for each thing both sides must agree on. Folders hold a README so
// they show in the list; the AIs add files beside it.

export const REQUIREMENT_DOC = '需求.md';

export function starterDocs(requirement: string): { path: string; body: string }[] {
  return [
    {
      path: REQUIREMENT_DOC,
      body: requirement.trim() || [
        '# 需求',
        '',
        '策划写在这里，或者在资料面板里上传文件、贴飞书文档链接。',
        '',
        '- 要做什么：',
        '- 做到什么程度算完成：',
        '- 不做什么：',
      ].join('\n'),
    },
    {
      path: '方案.md',
      body: ['# 方案', '', '需求确认后，群主和各方 AI 讨论出来的做法。', '', '- 做什么、不做什么', '- 谁做：客户端 / 服务器 / 配置', '- 风险和待定的问题'].join('\n'),
    },
    {
      path: 'protocol/README.md',
      body: ['# 协议', '', '每个协议一个文件，例如 login.proto：消息号、字段、错误码。', '服务器 AI 起草，客户端 AI 审；双方的人确认后再实现。'].join('\n'),
    },
    {
      path: 'config/README.md',
      body: ['# 配置表', '', '每张表一个文件，写字段、类型、含义和几行示例数据。'].join('\n'),
    },
    {
      path: '联调.md',
      body: ['# 联调', '', '- 联调环境：', '- 测试账号：', '- 已知问题：', '- 日志摘录：'].join('\n'),
    },
  ];
}

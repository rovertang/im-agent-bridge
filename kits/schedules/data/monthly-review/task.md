# 综合月报

```json
{
  "title": "综合月报",
  "period": "previous-month",
  "cron": "5 7 1 * *",
  "steps": [
    {
      "id": "todos",
      "module": "todos",
      "title": "待办",
      "instruction": "汇总上月完成和取消的待办，列出跨月未完成项和报告日仍逾期的事项。把月结数据与当前清单分开标明。",
      "optional": true
    },
    {
      "id": "ledger",
      "module": "ledger",
      "title": "账本",
      "instruction": "报告上月总笔数、分币种收支净额和主要账目。使用脚本给出的金额，内部转账单列。",
      "optional": true
    },
    {
      "id": "ideas",
      "module": "ideas",
      "title": "想法",
      "instruction": "逐条覆盖上月想法，按有依据的共同主题整理并保留各来源路径。",
      "optional": true
    },
    {
      "id": "collect",
      "module": "collect",
      "title": "收集",
      "instruction": "汇总上月各类型收集数量，列出归档条目和来源路径。可提炼有概览的文字、网页和文档。图片、视频和语音只列名称和路径，不要转写语音。",
      "optional": true
    }
  ]
}
```

# 综合日报

```json
{
  "title": "综合日报",
  "period": "previous-day",
  "cron": "0 7 * * *",
  "steps": [
    {
      "id": "todos",
      "module": "todos",
      "title": "待办",
      "instruction": "列出报告日到期和仍逾期的待办。列明回顾日内完成或取消的事项。其余未完成项简要交代数量和近期事项。",
      "optional": true
    },
    {
      "id": "ledger",
      "module": "ledger",
      "title": "账本",
      "instruction": "报告统计日期内的笔数、分币种收入、支出和净额。使用脚本给出的金额。内部转账单列，必要时补充交易明细。",
      "optional": true
    },
    {
      "id": "ideas",
      "module": "ideas",
      "title": "想法",
      "instruction": "逐条提炼想法，保留观点、语气和未确定之处，附原记录路径。",
      "optional": true
    },
    {
      "id": "collect",
      "module": "collect",
      "title": "收集",
      "instruction": "列出本期各类型的收集数量。文字、网页、文档可参考原有概览并附相对路径。图片、视频和语音只列名称和路径，不要转写语音。",
      "optional": true
    }
  ]
}
```

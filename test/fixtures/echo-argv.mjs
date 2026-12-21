// echo-argv：把收到的 argv 打成 JSON（供「参数转发」类测试用：只回显，不执行任何东西）
process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\n");

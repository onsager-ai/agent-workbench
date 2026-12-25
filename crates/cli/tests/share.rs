#[path = "../src/share.rs"]
mod share;

#[test]
fn help_and_bad_arguments_do_not_transfer() {
    assert_eq!(share::run(&["share".into(), "--help".into()]), 0);
    assert_eq!(share::run(&["share".into(), "put".into()]), 2);
}
